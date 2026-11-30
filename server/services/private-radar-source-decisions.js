const { normalize } = require('./private-radar-research-sources');

function matchedQuote(body, anchor) {
  const required = normalize(anchor, 180);
  const index = body.toLowerCase().indexOf(required.toLowerCase());
  if (index<0) return null;
  const end = index + required.length;
  return body.slice(Math.max(0,index-40),Math.min(body.length,end+65)).trim();
}

function sourceDecisions(documents, day, rules) {
  return rules.flatMap(({url,anchors,...card})=>{
    const primary=documents.find(doc=>doc.url===url);
    const quotes=primary && anchors.map(anchor=>matchedQuote(primary.body,anchor));
    if (!quotes || quotes.some(quote=>!quote)) return [];
    const source={url:primary.url,label:primary.label};
    return [{...card,method:'source_rule',first_found:day,official_date:primary.published,
      sources:[source],evidence:quotes.map(quote=>({...source,quote,published:primary.published}))}];
  });
}

module.exports = { sourceDecisions };
