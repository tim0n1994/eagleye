-- A singleton row makes the revision check and the publication one atomic update.
CREATE TABLE site_appearance (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  revision INTEGER NOT NULL DEFAULT 0 CHECK (revision >= 0),
  config_json TEXT NOT NULL CHECK (json_valid(config_json))
);
-- Initial selection only. Later catalog changes must preserve published choices.
INSERT INTO site_appearance (id, config_json) VALUES (1, '{
  "version": 1,
  "site": "desk",
  "overrides": {
    "digest": "editorial",
    "papers": "research",
    "physical-ai": "research",
    "ai-education": "editorial",
    "neuroscience": "research",
    "sources": "index",
    "discover": "editorial",
    "topics": "research",
    "tags": "index",
    "trends": "index",
    "trajectory": "research",
    "compare": "index",
    "compare-entities": "index",
    "stories": "research",
    "search": "index",
    "saved": "focus",
    "year": "editorial",
    "publishing": "focus",
    "publishing-arxiv": "research",
    "system-status": "index",
    "help": "focus",
    "account": "focus",
    "pricing": "index",
    "privacy": "focus",
    "browser-publishing": "focus"
  }
}');
