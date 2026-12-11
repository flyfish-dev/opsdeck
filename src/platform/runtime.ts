/** Build-time isolation: the public practice app never opens a real ledger. */
export const publicDemo = import.meta.env?.MODE === 'public-demo';
export const ledgerDatabaseName = publicDemo ? 'opsdeck-public-practice-v9' : 'indiebiz-manager-v9';
export const ledgerBroadcastName = publicDemo ? 'opsdeck-public-practice-revisions-v9' : 'indiebiz-revisions-v9';
