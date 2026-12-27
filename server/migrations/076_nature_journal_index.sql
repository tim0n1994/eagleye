UPDATE sources SET feed_url = 'https://api.crossref.org/journals/1097-6256/works', connector_type = 'crossref'
WHERE slug = 'neuroscience-nature' AND feed_url = 'https://www.nature.com/neuro.rss';
