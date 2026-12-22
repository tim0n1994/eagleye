-- Read counts per backend without scanning vector_json payloads.
CREATE INDEX IF NOT EXISTS idx_kg_vector_inventory
  ON item_vectors(vector_type, model_name, dimension);
