#!/usr/bin/env python3
"""Export factual API index metadata; never publish the full captured index.

No network calls, repository reads, or business requests are performed.
The 19 implementation mappings are facts audited at BASELINE_COMMIT.
Capture metadata is allowlisted; local paths and descriptive source text are
not copied to outputs. A previously generated catalog is also accepted as
--capture-metadata when reproducing the same source snapshot.
"""
import argparse
from collections import Counter
import csv
import hashlib
import json
from pathlib import Path
import re

BASELINE_COMMIT = '36dfa2361ca95eb62ba71c433bc81ff1f9afed21'
BASELINE_TREE = '6995db7358fabca6e2ab70b482006c2355d127ed'
REPOSITORY_URL = 'https://github.com/flyfish-dev/opsdeck'

# apiId, operation, implementation status, actual provider path, declaration
# line, and gateway call lines in the fixed source commit.
OPERATIONS = [
    ('66678749', 'orgLoad', 'declared_only', '/v2/public/org/loadOrgTaxInfo', 5, []),
    ('66706506', 'orgQuery', 'query_wired', '/v2/public/org/queryOrgInfo', 6, [57]),
    ('518018734', 'vatVersionStart', 'query_wired', '/v2/tax/qys/loadVatVersionUpgrade', 7, [69]),
    ('518020369', 'vatVersionGet', 'query_wired', '/v2/tax/qys/vatVersionUpgradeResult', 8, [74]),
    ('66960663', 'obligationStart', 'query_wired', '/v2/tax/qys/loadTaxItemTask', 9, [166]),
    ('67007395', 'taskQuery', 'query_wired', '/v2/tax/qys/queryTaskTaxInfo', 10, [169]),
    ('67919304', 'declarationTaskQuery', 'query_wired', '/v2/tax/qys/queryTaskInfo', 11, [335]),
    ('69420373', 'vatInitStart', 'wired_but_guard_blocked', '/v2/tax/qys/loadInitDataTask', 12, [189]),
    ('69497719', 'vatInitGet', 'wired_but_guard_blocked', '/v2/tax/qys/getInitData', 13, [193]),
    ('67298736', 'vatSubmit', 'wired_but_guard_blocked', '/v2/tax/qys/writeTaxData', 14, [366]),
    ('286566702', 'pitSubmit', 'submission_wired_restricted', '/v2/scjy/report/send', 15, [366]),
    ('286566703', 'pitFeedback', 'query_wired', '/v2/scjy/report/getFeedback', 16, [325]),
    ('280664069', 'pitIdentity', 'query_wired', '/v2/scjy/basic/getEnterpriseAndInvestorInfo', 17, [80]),
    ('286566700', 'pitCalculate', 'declared_only', '/v2/scjy/calculateTax/calculateASynIndividualIncomeTax', 18, []),
    ('286566701', 'pitCalculationFeedback', 'declared_only', '/v2/scjy/calculateTax/getASynIndividualIncomeTaxFeedback', 19, []),
    ('278152245', 'pitPrepayment', 'query_wired', '/v2/scjy/calculateTax/getRevenueExpenseAndPrepaymentInfo', 20, [82]),
    ('285032081', 'pitPaymentStatus', 'query_wired', '/v2/scjy/payment/checkStatus', 21, [328]),
    ('286566705', 'pitDeclarationStatus', 'query_wired', '/v2/scjy/report/checkStatus', 22, [97]),
    ('280656266', 'pitTaxCertificate', 'query_wired', '/v2/scjy/payment/getWithheldVoucher', 23, [385]),
]
SOURCE_FILES = [
    ('server/qixiangyun.mjs', '797f257ac8851c4b566dc4980e0903c7f3ac0a3fe6d97cce17d0a272069fd15c'),
    ('server/gateway.mjs', '32fc0b4f3d45c4f0e07bba8ffe7aeba1e0e4ebb9d36ac929b0d0066ec92a0228'),
    ('server/config.mjs', '360379d84708b669eff4a890447372c13bad883b11863d1bd190b47af927f9e7'),
    ('server/vat-version.mjs', '9c706631792fdf61d0b00697839b22b637fa9837d5b21017e9a737bc387c42f3'),
]
ENTRY_RE = re.compile(r'^- (?:(.*?) )?\[([^\]]+)\]\((https://[^)]+/(api|doc)-(\d+)\.md)\):\s*(.*)$')
LABEL_RULES = [
    ('deprecated', r'(?:接口)?已废弃|已弃用|已停用'),
    ('maintenance_notice', r'未维护|不再维护|不维护'),
    ('planned_removal_notice', r'即将下线|下架'),
    ('legacy_label', r'旧版|老接口'),
    ('version_label_only', r'V1\.0'),
]


def parse_source(raw):
    text = raw.decode('utf-8')
    entries, doc_ids = [], []
    by_api = {row[0]: row for row in OPERATIONS}
    for line_number, line in enumerate(text.splitlines(), 1):
        match = ENTRY_RE.match(line)
        if not match:
            continue
        group, name, source_url, kind, entry_id, index_summary = match.groups()
        if kind == 'doc':
            doc_ids.append(entry_id)
            continue
        group = group or ''
        labels = []
        for label_type, expression in LABEL_RULES:
            for observed_in, value in [('group', group), ('name', name), ('indexSummary', index_summary)]:
                for label in re.finditer(expression, value):
                    labels.append({'type': label_type, 'text': label.group(0), 'observedIn': observed_in})
        # The index summary is consulted only for literal status labels; its
        # wording and the original line are never emitted.
        mapped = by_api.get(entry_id)
        entry = {
            'apiId': entry_id,
            'name': name,
            'group': group,
            'sourceUrl': source_url,
            'indexLine': line_number,
            'observedLabels': labels,
            'callbackLabelObserved': '回调' in group or '回调' in name,
            'availability': 'not_verified',
            'opsdeckOperation': mapped[1] if mapped else '',
            'implementationStatus': mapped[2] if mapped else 'not_mapped_in_baseline',
            'method': 'POST' if mapped else '',
            'requestPath': mapped[3] if mapped else '',
            'opsdeckAuth': 'application_oauth' if entry_id == '66569900' else '',
            'shanxiContractStatus': 'current_contract_not_obtained',
        }
        if entry['opsdeckAuth']:
            entry['implementationStatus'] = 'authentication_implemented'
        entries.append(entry)
    ids = [e['apiId'] for e in entries]
    if len(ids) != len(set(ids)):
        raise ValueError('Duplicate API IDs in index')
    if set(ids) != set(re.findall(r'/api-(\d+)\.md', text)):
        raise ValueError('Unparsed API links in index')
    if len(doc_ids) != len(set(doc_ids)):
        raise ValueError('Duplicate explanatory document IDs in index')
    if not set(by_api).issubset(ids) or sum(bool(e['opsdeckOperation']) for e in entries) != 19:
        raise ValueError('The fixed 19-operation mapping is incomplete')
    if sum(bool(e['requestPath']) for e in entries) != 19:
        raise ValueError('Only the 19 verified business mappings may have request paths')
    if sum(bool(e['opsdeckAuth']) for e in entries) != 1:
        raise ValueError('Expected one separate OAuth marker')
    return entries, doc_ids


def capture_metadata(metadata, raw):
    # Only these fields can cross into the public fact catalog.
    source = metadata.get('metadata', {}).get('sourceCapture') or metadata.get('sourceCapture') or metadata
    expected_hash = source.get('sha256') or source.get('captureSha256')
    actual_hash = hashlib.sha256(raw).hexdigest()
    if expected_hash != actual_hash:
        raise ValueError('Source snapshot does not match the supplied capture SHA-256')
    url = source.get('sourceIndexUrl') or source.get('sourceUrl')
    start, end = source.get('readStartedAtUtc'), source.get('readCompletedAtUtc')
    if not url or not start or not end:
        raise ValueError('Source URL and actual UTC capture interval are required')
    return {
        'sourceIndexUrl': url,
        'readStartedAtUtc': start,
        'readCompletedAtUtc': end,
        'sha256': actual_hash,
        'bytes': len(raw),
        'captureMethod': 'Complete public browser-visible index text encoded as UTF-8; original HTTP byte identity is not asserted.',
        'fullCapturedTextPublished': False,
    }


def write_catalog(path, metadata, entries):
    # One entry per line keeps a public Git diff compact and reviewable.
    head = json.dumps(metadata, ensure_ascii=False, indent=2)
    rows = ',\n'.join('    ' + json.dumps(e, ensure_ascii=False, separators=(',', ':')) for e in entries)
    path.write_text('{\n  "metadata": ' + head + ',\n  "apis": [\n' + rows + '\n  ]\n}\n', encoding='utf-8')


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--input', type=Path, required=True, help='Complete captured public LLM index text; never copied into the output directory')
    parser.add_argument('--output-dir', type=Path, required=True)
    parser.add_argument('--capture-metadata', type=Path, required=True, help='Capture evidence JSON or a prior public fact catalog containing matching source provenance')
    args = parser.parse_args()
    raw = args.input.read_bytes()
    supplied_metadata = json.loads(args.capture_metadata.read_text('utf-8'))
    source = capture_metadata(supplied_metadata, raw)
    entries, doc_ids = parse_source(raw)
    top_counts = dict(Counter(e['group'].split(' > ')[0] or '(root)' for e in entries))
    second_counts = dict(Counter(' > '.join(e['group'].split(' > ')[:2]) or '(root)' for e in entries))
    baseline = {
        'repositoryUrl': REPOSITORY_URL,
        'commit': BASELINE_COMMIT,
        'tree': BASELINE_TREE,
        'scope': 'Fixed committed implementation baseline; later or uncommitted changes are excluded.',
        'sourceFiles': [{'path': p, 'sha256': h, 'url': f'{REPOSITORY_URL}/blob/{BASELINE_COMMIT}/{p}'} for p, h in SOURCE_FILES],
    }
    metadata = {
        'schemaVersion': 1,
        'sourceCapture': source,
        'countingRule': 'Unique api-ID document entries in the published index; explanatory doc-ID entries counted separately. API document count is not a count of distinct current callable HTTP operations.',
        'apiDocumentEntries': len(entries),
        'explanatoryDocumentEntries': len(doc_ids),
        'warning': f'{len(entries)} 个 API 文档条目不等于 {len(entries)} 个现行可调用 API；目录没有维护标记不代表活跃、已订购或山西支持。',
        'topLevelApiDocumentCounts': top_counts,
        'secondLevelApiDocumentCounts': second_counts,
        'apiDocumentsWithObservedLabels': sum(bool(e['observedLabels']) for e in entries),
        'apiDocumentsWithDeprecatedMaintenanceOrLegacyLabels': sum(any(l['type'] != 'version_label_only' for l in e['observedLabels']) for e in entries),
        'apiDocumentsWithCallbackLabel': sum(e['callbackLabelObserved'] for e in entries),
        'availabilityRule': 'All availability values remain not_verified; missing index labels do not establish current availability.',
        'shanxiContractRule': 'No current official Shanxi API contract was obtained in this audit. No Shanxi endpoint URL or path is inferred.',
        'methodAndRequestPathRule': 'Populated only for the 19 business operations audited in the fixed OpsDeck baseline; OAuth is separately marked and its method/path are left empty in the catalog.',
        'implementationStatusLegend': {
            'not_mapped_in_baseline': 'No mapping in the fixed 19-business-operation baseline.',
            'declared_only': 'Provider allowlist declaration without a runtime gateway callsite.',
            'query_wired': 'Query callsite exists, subject to configuration and business guards; no production acceptance claim.',
            'wired_but_guard_blocked': 'Callsite exists but current VAT guards block the path.',
            'submission_wired_restricted': 'Only the supported single-investor business-income A prepayment submission path, subject to all gates.',
            'authentication_implemented': 'Separate application OAuth implementation; not enterprise tax-bureau authorization.',
        },
        'baseline': baseline,
    }
    by_api = {e['apiId']: e for e in entries}
    operations = []
    for api_id, name, state, path, declaration, calls in OPERATIONS:
        e = by_api[api_id]
        operations.append({
            'apiId': api_id, 'name': e['name'], 'group': e['group'], 'sourceUrl': e['sourceUrl'],
            'indexLine': e['indexLine'], 'opsdeckOperation': name, 'implementationStatus': state,
            'method': 'POST', 'requestPath': path,
            'providerDeclarationLine': declaration, 'gatewayCallLines': calls,
            'availability': 'not_verified', 'shanxiContractStatus': 'current_contract_not_obtained',
        })
    operation_map = {
        'schemaVersion': 1,
        'sourceCapture': source,
        'baseline': baseline,
        'counts': {
            'declaredBusinessOperations': 19, 'businessOperationsWithGatewayCallsites': 16,
            'declaredOnly': 3, 'wiredButGuardBlocked': 3,
            'conditionallyCodeReachableBusinessOperations': 13,
            'conditionallyCodeReachableSubmissionOperations': 1,
            'separateOAuthAuthentication': 1,
        },
        'qualification': '代码可达不等于真实凭据、企业订购、办税授权、山西合同或生产验收已经完成。',
        'operations': operations,
        'authentication': {
            'apiId': '66569900', 'name': by_api['66569900']['name'],
            'sourceUrl': by_api['66569900']['sourceUrl'], 'indexLine': by_api['66569900']['indexLine'],
            'opsdeckAuth': 'application_oauth', 'implementationStatus': 'authentication_implemented',
            'method': '', 'requestPath': '', 'availability': 'not_verified',
            'shanxiContractStatus': 'current_contract_not_obtained',
        },
    }
    args.output_dir.mkdir(parents=True, exist_ok=True)
    write_catalog(args.output_dir / 'qxy-api-catalog.json', metadata, entries)
    with (args.output_dir / 'qxy-api-catalog.csv').open('w', encoding='utf-8-sig', newline='') as f:
        writer = csv.DictWriter(f, fieldnames=list(entries[0]), lineterminator='\n')
        writer.writeheader()
        for e in entries:
            writer.writerow({**e, 'observedLabels': json.dumps(e['observedLabels'], ensure_ascii=False, separators=(',', ':'))})
    (args.output_dir / 'qxy-operation-map.json').write_text(json.dumps(operation_map, ensure_ascii=False, indent=2) + '\n', encoding='utf-8')
    print(json.dumps({'apiDocumentEntries': len(entries), 'uniqueApiIds': len(by_api), 'mappedBusinessOperations': len(operations), 'separateOAuthMarkers': 1, 'sourceSha256': source['sha256'], 'baselineCommit': BASELINE_COMMIT}, ensure_ascii=False))


if __name__ == '__main__':
    main()
