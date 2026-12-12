import type { MarketStore } from './store.ts';

// A replay case starts with no visible writes on either connection, including the
// counter captured by snapshots and the sequence numbers used to break ties.
export function resetMarketStore(store: MarketStore) {
  store.db.exec(`BEGIN;
    DELETE FROM snapshots; DELETE FROM fetch_log; DELETE FROM filings;
    DELETE FROM news_symbols; DELETE FROM news_aliases; DELETE FROM news_items;
    DELETE FROM candles; DELETE FROM rates; DELETE FROM session_flags; DELETE FROM instruments;
    DELETE FROM sqlite_sequence;
    UPDATE write_order SET n = 0;
    COMMIT;`);
}
