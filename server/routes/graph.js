/**
 * Eagleye — Graph routes
 *
 * Knowledge-graph reads: legacy graph, KG v2, full graph and KG metrics.
 * Split out of api.js; handlers are unchanged.
 */

const { getDB } = require('../db/connection');
const { getFullGraph } = require('../services/topic-graph');
const { sendJSON, sendError } = require('./_shared');

function register(routes) {

  // --- Graph API ---
  routes['/api/graph'] = (req, res, _parsed) => {
    const db = getDB();
    if (!db) return sendError(res, 500, 'Database not available');

    // Get entities (legacy)
    const entities = db.prepare('SELECT * FROM entities').all();
    
    // Get links from item_entities (legacy)
    const links = db.prepare(`
      SELECT ie.entity_id as source, ie.item_id as target, i.title, i.category
      FROM item_entities ie
      JOIN items i ON ie.item_id = i.id
    `).all();

    // Build entity co-occurrence links
    const entityLinks = [];
    const itemToEntities = {};
    links.forEach(l => {
      if (!itemToEntities[l.target]) itemToEntities[l.target] = [];
      itemToEntities[l.target].push(l.source);
    });
    
    Object.values(itemToEntities).forEach(ents => {
      for (let i = 0; i < ents.length; i++) {
        for (let j = i + 1; j < ents.length; j++) {
          entityLinks.push({ source: ents[i], target: ents[j] });
        }
      }
    });

    // New graph data
    const topics = db.prepare('SELECT id, name as title FROM topics LIMIT 20').all();
    const graphEdges = db.prepare('SELECT * FROM graph_edges ORDER BY weight DESC LIMIT 100').all();

    sendJSON(res, 200, { 
      status: 'ok', 
      nodes: entities, 
      links: entityLinks,
      topics,
      graph_edges: graphEdges,
    });
  };

  // --- Graph V2 API (new knowledge graph) ---
  routes['/api/graph/v2'] = (req, res, parsed) => {
    const db = getDB();
    if (!db) return sendError(res, 500, 'Database not available');

    const topicId = parsed.query.topic_id;
    
    let nodes;
    let edges;

    if (topicId) {
      // Get neighborhood for a specific topic
      nodes = db.prepare(`
        SELECT id, name as label, 'topic' as type, status FROM topics WHERE id = ? OR parent_topic_id = ?
      `).all(topicId, topicId);
      
      edges = db.prepare(`
        SELECT * FROM graph_edges 
        WHERE (from_type = 'topic' AND from_id = ?) OR (to_type = 'topic' AND to_id = ?)
        LIMIT 100
      `).all(topicId, topicId);
    } else {
      // Get all topics as nodes
      const topics = db.prepare('SELECT id, name as label, \'topic\' as type, status FROM topics LIMIT 50').all();
      const tags = db.prepare('SELECT id, name as label, \'tag\' as type FROM tags LIMIT 50').all();
      nodes = [...topics, ...tags];
      edges = db.prepare('SELECT * FROM graph_edges ORDER BY weight DESC LIMIT 200').all();
    }

    sendJSON(res, 200, { status: 'ok', nodes, edges });
  };

  // --- KG v2 Metrics API ---
  routes['/api/kg/metrics'] = async (_req, res) => {
    try {
      const metrics = await require('../services/radar').readRadar({ view: 'kg-metrics' });
      if (!metrics) {
        res.setHeader('Cache-Control', 'no-store');
        res.setHeader('Retry-After', '15');
        return sendJSON(res, 202, { status: 'pending', retry_after_seconds: 15 });
      }
      sendJSON(res, 200, { status: 'ok', ...metrics });
    } catch (error) {
      console.error('[kg-metrics]', error.message);
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('Retry-After', '15');
      sendError(res, 503, 'Graph metrics temporarily unavailable');
    }
  };

  // --- Full Knowledge Graph API ---
  routes['/api/graph/full'] = (req, res, _parsed) => {
    const db = getDB();
    if (!db) return sendError(res, 500, 'Database not available');

    const graph = getFullGraph();
    sendJSON(res, 200, { status: 'ok', ...graph });
  };

  // Retired presentation endpoint; preserve the knowledge data itself.
  routes['/api/kg3d'] = (_req,res) => sendJSON(res,410,{ error:'3D view retired',replacement:'/topics' });
}

module.exports = register;
