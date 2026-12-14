//! Versioned private-cloud cryptographic primitives. No key or bearer persistence.
//! Recovery and derived keys deliberately do not implement Debug or Serialize.
use aes_gcm::{
    aead::{Aead, KeyInit, Payload},
    Aes256Gcm, Nonce,
};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use hkdf::Hkdf;
use rand::{rngs::OsRng, RngCore};
use sha2::{Digest, Sha256};
use zeroize::Zeroizing;

pub const MAX_PLAINTEXT_CHUNK_BYTES: usize = 4 * 1024 * 1024;
pub const MAX_CIPHER_CHUNK_BYTES: usize = MAX_PLAINTEXT_CHUNK_BYTES + 12 + 16;
const ENCRYPTION_INFO: &[u8] = b"opsdeck.cloud.v1.encryption";
const AUTHENTICATION_INFO: &[u8] = b"opsdeck.cloud.v1.authentication";

pub(crate) fn valid_hex(value: &str, size: usize) -> bool {
    value.len() == size
        && value
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}
pub fn validate_vault_id(value: &str) -> Result<(), String> {
    if !valid_hex(value, 32) {
        return Err("云端仓库标识无效。".into());
    }
    Ok(())
}
pub fn sha256(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}
fn hex_bytes(bytes: &[u8]) -> String {
    const DIGITS: &[u8] = b"0123456789abcdef";
    let mut result = String::with_capacity(bytes.len() * 2);
    for b in bytes {
        result.push(DIGITS[(b >> 4) as usize] as char);
        result.push(DIGITS[(b & 15) as usize] as char);
    }
    result
}

pub struct RecoveryMaterial {
    vault_id: String,
    secret: Zeroizing<[u8; 32]>,
}
impl RecoveryMaterial {
    pub fn vault_id(&self) -> &str {
        &self.vault_id
    }
    /// Sensitive one-time display/export material. The caller must not log it or
    /// put it in SQLite, preferences, URLs, crash receipts or cloud manifests.
    pub fn encoded(&self) -> String {
        let prefix = format!(
            "ODK1.{}.{}",
            self.vault_id,
            URL_SAFE_NO_PAD.encode(self.secret.as_ref())
        );
        format!("{prefix}.{}", &sha256(prefix.as_bytes())[..8])
    }
    pub fn derive_keys(&self) -> Result<DerivedKeys, String> {
        derive_keys(&self.vault_id, &self.secret)
    }
}

pub fn generate_recovery(vault_id: &str) -> Result<RecoveryMaterial, String> {
    validate_vault_id(vault_id)?;
    let mut secret = Zeroizing::new([0u8; 32]);
    OsRng
        .try_fill_bytes(secret.as_mut())
        .map_err(|_| "系统安全随机数不可用，未创建恢复密钥。")?;
    Ok(RecoveryMaterial {
        vault_id: vault_id.into(),
        secret,
    })
}

pub fn parse_recovery(code: &str) -> Result<RecoveryMaterial, String> {
    let code = code.trim();
    if code.len() != 90 {
        return Err("恢复密钥格式或长度不正确。".into());
    }
    let fields: Vec<_> = code.split('.').collect();
    if fields.len() != 4
        || fields[0] != "ODK1"
        || !valid_hex(fields[1], 32)
        || !valid_hex(fields[3], 8)
    {
        return Err("恢复密钥格式不正确。".into());
    }
    let prefix = code.rsplit_once('.').ok_or("恢复密钥格式不正确。")?.0;
    if &sha256(prefix.as_bytes())[..8] != fields[3] {
        return Err("恢复密钥校验失败，请核对完整恢复密钥。".into());
    }
    let decoded = Zeroizing::new(
        URL_SAFE_NO_PAD
            .decode(fields[2])
            .map_err(|_| "恢复密钥编码不正确。")?,
    );
    if decoded.len() != 32 || URL_SAFE_NO_PAD.encode(decoded.as_slice()) != fields[2] {
        return Err("恢复密钥编码不正确。".into());
    }
    let mut secret = Zeroizing::new([0u8; 32]);
    secret.copy_from_slice(&decoded);
    Ok(RecoveryMaterial {
        vault_id: fields[1].into(),
        secret,
    })
}

pub struct DerivedKeys {
    vault_id: String,
    encryption: Zeroizing<[u8; 32]>,
    authentication: Zeroizing<[u8; 32]>,
}
impl DerivedKeys {
    pub fn vault_id(&self) -> &str {
        &self.vault_id
    }
    /// Sensitive HTTP credential; returned only to the native network/keyring layer.
    pub fn auth_bearer(&self) -> String {
        hex_bytes(self.authentication.as_ref())
    }
    /// A one-way identifier of a uniformly random encryption key, for cache isolation.
    /// It must not be used in place of a key, bearer or proof of server authorization.
    pub fn key_fingerprint(&self) -> String {
        let mut digest = Sha256::new();
        digest.update(b"opsdeck.cloud.v1.key-fingerprint|");
        digest.update(self.encryption.as_ref());
        format!("{:x}", digest.finalize())
    }
    fn aad(&self) -> String {
        format!("opsdeck.cloud.v1|{}", self.vault_id)
    }
}

pub fn derive_keys(vault_id: &str, recovery_bytes: &[u8; 32]) -> Result<DerivedKeys, String> {
    validate_vault_id(vault_id)?;
    let hkdf = Hkdf::<Sha256>::new(Some(vault_id.as_bytes()), recovery_bytes);
    let mut keys = DerivedKeys {
        vault_id: vault_id.into(),
        encryption: Zeroizing::new([0; 32]),
        authentication: Zeroizing::new([0; 32]),
    };
    hkdf.expand(ENCRYPTION_INFO, keys.encryption.as_mut())
        .map_err(|_| "云端加密密钥派生失败。")?;
    hkdf.expand(AUTHENTICATION_INFO, keys.authentication.as_mut())
        .map_err(|_| "云端认证密钥派生失败。")?;
    Ok(keys)
}

/// Wire format: random nonce[12] || ciphertext || GCM authentication tag[16].
pub fn encrypt_chunk(keys: &DerivedKeys, plain: &[u8]) -> Result<Vec<u8>, String> {
    if plain.len() > MAX_PLAINTEXT_CHUNK_BYTES {
        return Err("云备份单块明文超过4 MiB。".into());
    }
    let cipher =
        Aes256Gcm::new_from_slice(keys.encryption.as_ref()).map_err(|_| "云备份加密密钥无效。")?;
    let mut nonce = [0u8; 12];
    OsRng
        .try_fill_bytes(&mut nonce)
        .map_err(|_| "系统安全随机数不可用，未加密云备份。")?;
    let encrypted = cipher
        .encrypt(
            Nonce::from_slice(&nonce),
            Payload {
                msg: plain,
                aad: keys.aad().as_bytes(),
            },
        )
        .map_err(|_| "云备份分块加密失败。")?;
    let mut output = Vec::with_capacity(12 + encrypted.len());
    output.extend_from_slice(&nonce);
    output.extend_from_slice(&encrypted);
    Ok(output)
}

pub fn decrypt_chunk(keys: &DerivedKeys, encrypted: &[u8]) -> Result<Vec<u8>, String> {
    if encrypted.len() < 28 || encrypted.len() > MAX_CIPHER_CHUNK_BYTES {
        return Err("云备份密文长度不正确或内容不完整。".into());
    }
    let cipher =
        Aes256Gcm::new_from_slice(keys.encryption.as_ref()).map_err(|_| "云备份加密密钥无效。")?;
    cipher
        .decrypt(
            Nonce::from_slice(&encrypted[..12]),
            Payload {
                msg: &encrypted[12..],
                aad: keys.aad().as_bytes(),
            },
        )
        .map_err(|_| "云备份认证失败：恢复密钥不正确，或数据已损坏；本地账套未改变。".into())
}

#[cfg(test)]
mod tests {
    use super::*;
    const VAULT: &str = "0123456789abcdef0123456789abcdef";
    #[test]
    fn recovery_roundtrip_and_corruption_rejected() {
        let recovery = generate_recovery(VAULT).unwrap();
        let code = recovery.encoded();
        assert_eq!(code.len(), 90);
        assert_eq!(
            parse_recovery(&code)
                .unwrap()
                .derive_keys()
                .unwrap()
                .auth_bearer(),
            recovery.derive_keys().unwrap().auth_bearer()
        );
        let mut changed = code.clone().into_bytes();
        changed[45] = if changed[45] == b'A' { b'B' } else { b'A' };
        assert!(parse_recovery(std::str::from_utf8(&changed).unwrap()).is_err());
        for value in [
            &code[..89],
            &format!("{code}x"),
            &code.replace("ODK1", "ODI1"),
            &code.replace("0123", "ABCD"),
        ] {
            assert!(parse_recovery(value).is_err());
        }
        assert!(generate_recovery("../vault").is_err());
    }
    #[test]
    fn independent_contexts_keys_and_random_nonce() {
        let keys = derive_keys(VAULT, &[42; 32]).unwrap();
        // Independently calculated with Python hashlib/hmac HKDF extract+expand;
        // this pins the ASCII salt and both protocol context labels.
        assert_eq!(
            hex_bytes(keys.encryption.as_ref()),
            "019db218c36aaae4c233413e99a1e67bc9cc36d86250452ab48668bfb3933a05"
        );
        assert_eq!(
            keys.auth_bearer(),
            "10b7cd4c15a7b90d9a1bfa2cfb170c430db7996cf3f3d457f26fb3ed82c5be7e"
        );
        assert_ne!(keys.encryption.as_ref(), keys.authentication.as_ref());
        let other = derive_keys("abcdef0123456789abcdef0123456789", &[42; 32]).unwrap();
        assert_ne!(keys.auth_bearer(), other.auth_bearer());
        let a = encrypt_chunk(&keys, b"private local fixture").unwrap();
        let b = encrypt_chunk(&keys, b"private local fixture").unwrap();
        assert_ne!(&a[..12], &b[..12]);
        assert_ne!(a, b);
        assert_eq!(decrypt_chunk(&keys, &a).unwrap(), b"private local fixture");
        assert!(decrypt_chunk(&other, &a).is_err());
    }
    #[test]
    fn tampering_wrong_key_truncation_and_limits_are_rejected() {
        let keys = derive_keys(VAULT, &[3; 32]).unwrap();
        let encrypted = encrypt_chunk(&keys, b"fixture data never submitted").unwrap();
        for offset in [0, 11, 12, encrypted.len() - 1] {
            let mut bad = encrypted.clone();
            bad[offset] ^= 0x40;
            assert!(decrypt_chunk(&keys, &bad).is_err());
        }
        for length in [0, 12, 27, encrypted.len() - 1] {
            assert!(decrypt_chunk(&keys, &encrypted[..length]).is_err());
        }
        let mut extra = encrypted.clone();
        extra.push(0);
        assert!(decrypt_chunk(&keys, &extra).is_err());
        assert!(decrypt_chunk(&derive_keys(VAULT, &[4; 32]).unwrap(), &encrypted).is_err());
        assert!(encrypt_chunk(&keys, &vec![0; MAX_PLAINTEXT_CHUNK_BYTES + 1]).is_err());
        assert!(decrypt_chunk(&keys, &vec![0; MAX_CIPHER_CHUNK_BYTES + 1]).is_err());
        assert!(decrypt_chunk(&keys, &encrypt_chunk(&keys, &[]).unwrap())
            .unwrap()
            .is_empty());
    }
}
