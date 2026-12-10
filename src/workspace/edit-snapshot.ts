import type { BusinessProfile, PlatformState } from '../core/types';

type RecordCollection = 'contracts' | 'invoices' | 'transactions' | 'vouchers';
export type EditSnapshot = { collection: RecordCollection | 'profile'; id: string; value: string };

// Compare values, including attachments, without depending on JSON property order.
function snapshotValue(value: unknown): string {
  return JSON.stringify(value, (_key, item: unknown) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return item;
    return Object.fromEntries(Object.entries(item).sort(([a], [b]) => a.localeCompare(b)));
  }) ?? '';
}

export function captureRecordEdit(collection: RecordCollection, record?: { id: string }): EditSnapshot | undefined {
  return record?.id ? { collection, id: record.id, value: snapshotValue(record) } : undefined;
}

export function captureProfileEdit(profile: BusinessProfile): EditSnapshot {
  return { collection: 'profile', id: '', value: snapshotValue(profile) };
}

/** Check after acquiring the persistence gate, including any cross-window refresh. */
export function assertEditUnchanged(state: PlatformState, snapshot?: EditSnapshot): void {
  if (!snapshot) return;
  const current = snapshot.collection === 'profile' ? state.profile : state[snapshot.collection].find(row => row.id === snapshot.id);
  if (snapshot.value !== snapshotValue(current)) {
    throw new Error('这份资料已被更新，本次未覆盖。请关闭编辑并重新打开最新资料后再保存。');
  }
}
