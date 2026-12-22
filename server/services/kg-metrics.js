'use strict';

const fs = require('node:fs');
const path = require('node:path');

const sqlDir = path.resolve(__dirname, '../../kg-worker/eagleye_kg/sql');
const workloadSQL = fs.readFileSync(path.join(sqlDir, 'kg-workload.sql'), 'utf8');
const counts = [
  'eligible', 'missing_features', 'missing_embeddings', 'missing_topic_vectors',
  'missing_dynamic_assignments', 'missing_topics', 'pending', 'ready',
];

function readWorkload(db, backend = process.env.KG_EMBED_BACKEND || 'hash') {
  if (!['hash', 'fastembed', 'auto'].includes(backend)) throw new Error('Invalid KG_EMBED_BACKEND');
  const rows = db.prepare(workloadSQL).all({ backend });
  const totals = { backend };
  for (const key of counts) totals[key] = rows.reduce((sum, row) => sum + row[key], 0);
  return { ...totals, by_source: rows };
}

function readWorkloadFile() {
  const Database = require('better-sqlite3');
  const db = new Database(require('../config').getDBPath(), { readonly: true, fileMustExist: true });
  try {
    return readWorkload(db);
  } finally {
    db.close();
  }
}

// Row counts and per-source coverage walk million-row indexes and only move
// with the two-hourly drainer. Each worker process reuses them for a while.
const SLOW_SECTIONS_TTL_MS = 10 * 60000;
let slowSections = { db: null, at: 0, tables: null, coverage: null };

function readCoverage(db) {
  const coverageSQL = fs.readFileSync(path.join(sqlDir, 'kg-coverage.sql'), 'utf8');
  return db.prepare(coverageSQL).all().map(row => {
    const pct = value => row.items ? Math.round(value / row.items * 1000) / 10 : 0;
    return {
      ...row,
      feature_coverage_pct: pct(row.with_features),
      tag_coverage_pct: pct(row.with_tags),
      topic_coverage_pct: pct(row.with_topics),
      entity_coverage_pct: pct(row.with_entities),
      vector_coverage_pct: pct(row.with_vectors),
    };
  });
}

function countTables(db) {
  const tables = {};
  for (const table of [
    'information_items', 'topic_taxonomy', 'dynamic_topics', 'item_features', 'kg_tags',
    'item_tag_assignments', 'entity_mentions', 'canonical_entities', 'item_topic_assignments',
    'item_vectors', 'kg_edges',
  ]) tables[table] = db.prepare(`SELECT COUNT(*) AS c FROM ${table}`).get().c;
  return tables;
}

// Recent runs, vector models and workload share the caller's read snapshot.
function getKGMetrics(db, { now = Date.now(), slowTtlMs = SLOW_SECTIONS_TTL_MS } = {}) {
  if (slowSections.db !== db.name || now - slowSections.at >= slowTtlMs) {
    slowSections = { db: db.name, at: now, tables: countTables(db), coverage: readCoverage(db) };
  }
  const recentRuns = db.prepare(`
    SELECT id, scope, scope_value, status, extractor_version, metrics, error, created_at, completed_at
    FROM kg_extraction_runs ORDER BY created_at DESC LIMIT 10
  `).all().map(row => {
    try { row.metrics = JSON.parse(row.metrics || '{}'); } catch { /* Preserve legacy text. */ }
    return row;
  });
  const vectorModels = db.prepare(`
    SELECT vector_type, model_name, dimension, COUNT(*) AS items FROM item_vectors
    GROUP BY vector_type, model_name, dimension ORDER BY items DESC, vector_type, model_name
  `).all();
  return {
    tables: slowSections.tables, coverage_by_source: slowSections.coverage,
    vector_models: vectorModels, recent_runs: recentRuns,
    workload: readWorkload(db),
  };
}

module.exports = { readWorkload, readWorkloadFile, getKGMetrics };
