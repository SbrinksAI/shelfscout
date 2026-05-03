export default async function handler(req, res) {
  // Allow requests from any origin (needed for browser apps)
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

  const { imageBase64 } = req.body;
  if (!imageBase64) return res.status(400).json({ error: 'No image provided' });

  try {
    // ── STEP 1: Send image to Claude to read spines ──────────────────────
    const claudeRes = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'anthropic-version': '2023-06-01',
        'x-api-key': process.env.ANTHROPIC_API_KEY,
      },
      body: JSON.stringify({
        model: 'claude-opus-4-5',
        max_tokens: 2000,
        system: `You are an expert rare and collectible book appraiser with 30 years of estate sale experience.
Analyze the bookshelf photo. For every book spine you can read, assess whether it could be worth over $20.
Consider: first editions, signed copies, limited print runs, out-of-print status, author significance, collector demand.
Return ONLY a raw JSON object — no markdown, no backticks, no extra text.
Format: {"total_books_spotted":NUMBER,"books":[{"title":"...","author":"...","value_tier":"high|medium|low","reason":"...","what_to_check":["..."],"tags":["..."]}]}
Only include books potentially worth over $20. Rank highest to lowest. Skip unreadable spines.
If no books readable: {"total_books_spotted":0,"books":[]}`,
        messages: [{
          role: 'user',
          content: [
            { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: imageBase64 } },
            { type: 'text', text: 'Analyze this bookshelf and identify potentially valuable books. Return only the JSON.' }
          ]
        }]
      })
    });

    if (!claudeRes.ok) {
      const err = await claudeRes.text();
      return res.status(500).json({ error: 'Claude API error: ' + err.slice(0, 200) });
    }

    const claudeData = await claudeRes.json();
    const raw = claudeData.content.map(b => b.text || '').join('');
    const first = raw.indexOf('{'), last = raw.lastIndexOf('}');
    if (first === -1) return res.status(500).json({ error: 'Claude returned no JSON' });

    const parsed = JSON.parse(raw.slice(first, last + 1));

    // ── STEP 2: Look up eBay completed/sold listings for each book ────────
    const booksWithPrices = await Promise.all(
      (parsed.books || []).map(async (book) => {
        try {
          const query = encodeURIComponent(`${book.title} ${book.author}`);
          const ebayRes = await fetch(
            `https://svcs.ebay.com/services/search/FindingService/v1` +
            `?OPERATION-NAME=findCompletedItems` +
            `&SERVICE-VERSION=1.0.0` +
            `&SECURITY-APPNAME=${process.env.EBAY_APP_ID}` +
            `&RESPONSE-DATA-FORMAT=JSON` +
            `&keywords=${query}` +
            `&categoryId=267` + // Books category
            `&itemFilter(0).name=SoldItemsOnly&itemFilter(0).value=true` +
            `&sortOrder=EndTimeSoonest` +
            `&paginationInput.entriesPerPage=10`
          );

          if (!ebayRes.ok) return { ...book, ebay_prices: null, ebay_search_url: buildEbayUrl(book) };

          const ebayData = await ebayRes.json();
          const items = ebayData?.findCompletedItemsResponse?.[0]?.searchResult?.[0]?.item || [];

          if (items.length === 0) return { ...book, ebay_prices: null, ebay_search_url: buildEbayUrl(book) };

          const prices = items
            .map(i => parseFloat(i.sellingStatus?.[0]?.currentPrice?.[0]?.['__value__']))
            .filter(p => !isNaN(p) && p > 0)
            .sort((a, b) => a - b);

          const min = prices[0];
          const max = prices[prices.length - 1];
          const avg = Math.round(prices.reduce((a, b) => a + b, 0) / prices.length);
          const count = prices.length;

          return {
            ...book,
            ebay_prices: { min, max, avg, count, range: `$${min}–$${max}` },
            ebay_search_url: buildEbayUrl(book)
          };
        } catch (e) {
          return { ...book, ebay_prices: null, ebay_search_url: buildEbayUrl(book) };
        }
      })
    );

    return res.status(200).json({
      total_books_spotted: parsed.total_books_spotted,
      books: booksWithPrices
    });

  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
}

function buildEbayUrl(book) {
  const q = encodeURIComponent(`${book.title} ${book.author} first edition`);
  return `https://www.ebay.com/sch/i.html?_nkw=${q}&LH_Complete=1&LH_Sold=1`;
}
