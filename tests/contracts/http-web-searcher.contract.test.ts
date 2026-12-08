import { describe, expect, test } from "vitest";
import { createDefaultExternalTools } from "../../src/adapters/web/http-web-fetcher.js";
import { HttpWebSearcher } from "../../src/adapters/web/http-web-searcher.js";
import { loadKokoroLiveConfig } from "../../src/cli/main.js";

describe("HTTP web searcher contract", () => {
  test("falls back to zero-key DuckDuckGo HTML search, resolves uddg redirect URLs, decodes HTML entities, and skips ad links", async () => {
    const requestedUrls: string[] = [];
    const mockFetch: typeof globalThis.fetch = async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      requestedUrls.push(url);
      const html = `<!doctype html>
        <html>
          <body>
            <div class="results">
              <div class="result result--ad">
                <a class="result__a" href="https://duckduckgo.com/y.js?ad_domain=ads.example">Sponsored Ad</a>
                <a class="result__snippet">Buy stuff</a>
              </div>
              <div class="result results_links">
                <a rel="nofollow" class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fsqlite.org%2Fwal.html&amp;rut=abc123">
                  Write-Ahead Logging &amp; <b>SQLite</b>
                </a>
                <a class="result__snippet" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fsqlite.org%2Fwal.html">
                  Readers &amp; writers do not block each other in <b>WAL</b> mode.
                </a>
              </div>
              <div class="result results_links">
                <a class="result__a" href="/l/?uddg=https%3A%2F%2Fnodejs.org%2Fapi%2Fsqlite.html">
                  Node.js &#39;node:sqlite&#39; Docs
                </a>
                <div class="result__snippet">Built-in SQLite module in Node.js core.</div>
              </div>
              <div class="result results_links">
                <a class="result__a" href="https://example.com/direct-link">Direct Link Result</a>
                <a class="result__snippet">Direct &quot;HTTPS&quot; href without redirect wrapper.</a>
              </div>
            </div>
          </body>
        </html>`;

      return new Response(html, {
        status: 200,
        headers: { "Content-Type": "text/html; charset=utf-8" }
      });
    };

    const searcher = new HttpWebSearcher({ fetch: mockFetch, maxResults: 5 });
    const results = await searcher.webSearch("SQLite WAL concurrency");

    expect(requestedUrls).toHaveLength(1);
    expect(requestedUrls[0]).toBe(
      "https://html.duckduckgo.com/html/?q=SQLite%20WAL%20concurrency"
    );
    expect(results).toEqual([
      {
        title: "Write-Ahead Logging & SQLite",
        url: "https://sqlite.org/wal.html",
        snippet: "Readers & writers do not block each other in WAL mode."
      },
      {
        title: "Node.js 'node:sqlite' Docs",
        url: "https://nodejs.org/api/sqlite.html",
        snippet: "Built-in SQLite module in Node.js core."
      },
      {
        title: "Direct Link Result",
        url: "https://example.com/direct-link",
        snippet: 'Direct "HTTPS" href without redirect wrapper.'
      }
    ]);

    const tools = createDefaultExternalTools({ webSearch: { fetch: mockFetch } });
    expect(typeof tools.webSearch).toBe("function");
    const wiredResults = await tools.webSearch!("SQLite WAL");
    expect(wiredResults[0].url).toBe("https://sqlite.org/wal.html");
  });

  test("supports configurable SearXNG/custom JSON and Tavily search endpoints with API key", async () => {
    const capturedCalls: Array<{
      url: string;
      method: string;
      authorization?: string;
      body?: string;
    }> = [];

    const mockFetch: typeof globalThis.fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const headers = new Headers(init?.headers);
      capturedCalls.push({
        url,
        method: init?.method ?? "GET",
        authorization: headers.get("authorization") ?? undefined,
        body: typeof init?.body === "string" ? init.body : undefined
      });

      return new Response(
        JSON.stringify({
          results: [
            {
              title: "SearXNG / Tavily Hit",
              url: "https://docs.example.com/hit",
              content: "Verified official documentation summary."
            }
          ]
        }),
        {
          status: 200,
          headers: { "Content-Type": "application/json" }
        }
      );
    };

    const searxngSearcher = new HttpWebSearcher({
      searchUrl: "https://search.internal.example/search",
      apiKey: "searx-token",
      fetch: mockFetch
    });
    const searxResults = await searxngSearcher.webSearch("Kokoro TS");

    expect(capturedCalls[0].method).toBe("GET");
    expect(capturedCalls[0].authorization).toBe("Bearer searx-token");
    const parsedGetUrl = new URL(capturedCalls[0].url);
    expect(parsedGetUrl.origin + parsedGetUrl.pathname).toBe(
      "https://search.internal.example/search"
    );
    expect(parsedGetUrl.searchParams.get("q")).toBe("Kokoro TS");
    expect(parsedGetUrl.searchParams.get("format")).toBe("json");
    expect(searxResults).toEqual([
      {
        title: "SearXNG / Tavily Hit",
        url: "https://docs.example.com/hit",
        snippet: "Verified official documentation summary."
      }
    ]);

    const tavilySearcher = new HttpWebSearcher({
      searchUrl: "https://api.tavily.com/search",
      apiKey: "tvly-secret-123",
      maxResults: 4,
      fetch: mockFetch
    });
    const tavilyResults = await tavilySearcher.webSearch("Node 24 SQLite");

    expect(capturedCalls[1].method).toBe("POST");
    expect(capturedCalls[1].url).toBe("https://api.tavily.com/search");
    expect(JSON.parse(capturedCalls[1].body!)).toEqual({
      api_key: "tvly-secret-123",
      query: "Node 24 SQLite",
      max_results: 4
    });
    expect(tavilyResults).toHaveLength(1);

    const liveConfig = loadKokoroLiveConfig({
      KOKORO_OWNER_IDS: "987654321",
      OPENAI_API_KEY: "shared-key",
      KOKORO_WEB_SEARCH_URL: "https://search.internal.example/search",
      KOKORO_WEB_SEARCH_API_KEY: "searx-token"
    });
    expect(liveConfig.webSearch).toEqual({
      searchUrl: "https://search.internal.example/search",
      apiKey: "searx-token"
    });
  });

  test("throws descriptive errors on HTTP failures, bot challenge pages, and request timeouts", async () => {
    const httpErrSearcher = new HttpWebSearcher({
      fetch: async () =>
        new Response("Rate limit", { status: 429, statusText: "Too Many Requests" })
    });
    await expect(httpErrSearcher.webSearch("test")).rejects.toThrow(/429/);

    const challengeSearcher = new HttpWebSearcher({
      fetch: async () =>
        new Response(
          '<html><body><div class="anomaly-modal">Please complete the following challenge</div></body></html>',
          { status: 200, headers: { "Content-Type": "text/html" } }
        )
    });
    await expect(challengeSearcher.webSearch("test")).rejects.toThrow(/challenge|blocked/i);

    const timeoutSearcher = new HttpWebSearcher({
      timeoutMs: 30,
      fetch: (_input, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            reject(new DOMException("The operation was aborted due to timeout", "TimeoutError"));
          });
        })
    });
    await expect(timeoutSearcher.webSearch("slow query")).rejects.toThrow(/timeout|aborted/i);
  });
});
