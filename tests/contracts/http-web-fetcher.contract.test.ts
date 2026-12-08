import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { afterEach, describe, expect, test } from "vitest";
import {
  createDefaultExternalTools,
  HttpWebFetcher
} from "../../src/adapters/web/http-web-fetcher.js";

describe("HTTP web page fetcher contract", () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    for (const fn of cleanups.splice(0).reverse()) {
      await fn();
    }
  });

  async function startMockWebServer(
    handler: (req: IncomingMessage, res: ServerResponse) => void
  ): Promise<string> {
    const server = createServer(handler);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const address = server.address();
    if (!address || typeof address === "string") {
      throw new Error("Unexpected address");
    }
    cleanups.push(
      () => new Promise<void>((resolve) => server.close(() => resolve()))
    );
    return `http://127.0.0.1:${address.port}`;
  }

  test("extracts clean HTML title, meta description, cover image, and article text while stripping scripts/styles/nav", async () => {
    const baseUrl = await startMockWebServer((req, res) => {
      if (req.url === "/article") {
        res.statusCode = 200;
        res.setHeader("Content-Type", "text/html; charset=utf-8");
        res.end(`<!doctype html>
          <html>
            <head>
              <title>SQLite FTS5 &amp; WAL 实践指南</title>
              <meta name="description" content="如何在单机 Node.js 中构建本地全文检索。" />
              <meta property="og:image" content="https://cdn.example.com/fts5-cover.png" />
              <style>.hidden { display: none; }</style>
              <script>window.__SECRET_NOISE__ = "should not appear";</script>
            </head>
            <body>
              <nav>首页 | 关于 | 登录</nav>
              <main>
                <article>
                  <h1>SQLite FTS5 &amp; WAL 实践指南</h1>
                  <p>使用 trigram 分词器可以无分词依赖地实现中日韩子串匹配。</p>
                  <p>配合 WAL 模式，并发读取不会被后台写入阻塞。</p>
                </article>
              </main>
              <footer>Copyright 2026</footer>
            </body>
          </html>`);
        return;
      }

      if (req.url === "/plain.txt") {
        res.statusCode = 200;
        res.setHeader("Content-Type", "text/plain; charset=utf-8");
        res.end("纯文本技术备忘：优先考虑端口适配器解耦。");
        return;
      }

      res.statusCode = 404;
      res.end("Not Found");
    });

    const fetcher = new HttpWebFetcher({ timeoutMs: 2000 });
    const htmlPage = await fetcher.fetchWebPage(`${baseUrl}/article`);

    expect(htmlPage.extractionStatus).toBe("full");
    expect(htmlPage.url).toBe(`${baseUrl}/article`);
    expect(htmlPage.title).toBe("SQLite FTS5 & WAL 实践指南");
    expect(htmlPage.summary).toBe("如何在单机 Node.js 中构建本地全文检索。");
    expect(htmlPage.coverImageUrl).toBe("https://cdn.example.com/fts5-cover.png");
    expect(htmlPage.textContent).toContain("trigram 分词器");
    expect(htmlPage.textContent).toContain("WAL 模式");
    expect(htmlPage.textContent).not.toContain("__SECRET_NOISE__");
    expect(htmlPage.textContent).not.toContain(".hidden");
    expect(htmlPage.textContent).not.toContain("首页 | 关于");

    const plainPage = await fetcher.fetchWebPage(`${baseUrl}/plain.txt`);
    expect(plainPage.extractionStatus).toBe("full");
    expect(plainPage.textContent).toContain("端口适配器解耦");
  });

  test("degrades gracefully with limited status and errorReason on 403 anti-crawl, timeout, and empty SPA shell", async () => {
    const baseUrl = await startMockWebServer((req, res) => {
      if (req.url === "/blocked") {
        res.statusCode = 403;
        res.setHeader("Content-Type", "text/html");
        res.end("<html><title>Access Denied</title><body>Forbidden</body></html>");
        return;
      }
      if (req.url === "/spa-empty") {
        res.statusCode = 200;
        res.setHeader("Content-Type", "text/html");
        res.end(`<html><head><title>Dynamic App</title><meta property="og:description" content="Client-side rendered" /></head><body><div id="root"></div><script>boot()</script></body></html>`);
        return;
      }
      if (req.url === "/slow") {
        // Intentionally hang longer than timeoutMs
        setTimeout(() => {
          if (!res.writableEnded) {
            res.end("too late");
          }
        }, 400);
        return;
      }
      res.statusCode = 500;
      res.end("error");
    });

    const fetcher = new HttpWebFetcher({ timeoutMs: 80 });

    const blocked = await fetcher.fetchWebPage(`${baseUrl}/blocked`);
    expect(blocked.extractionStatus).toBe("limited");
    expect(blocked.url).toBe(`${baseUrl}/blocked`);
    expect(blocked.errorReason).toMatch(/403/);

    const spaEmpty = await fetcher.fetchWebPage(`${baseUrl}/spa-empty`);
    expect(spaEmpty.extractionStatus).toBe("limited");
    expect(spaEmpty.title).toBe("Dynamic App");
    expect(spaEmpty.summary).toBe("Client-side rendered");
    expect(spaEmpty.errorReason).toBeTruthy();

    const timedOut = await fetcher.fetchWebPage(`${baseUrl}/slow`);
    expect(timedOut.extractionStatus).toBe("limited");
    expect(timedOut.url).toBe(`${baseUrl}/slow`);
    expect(timedOut.errorReason).toBeTruthy();

    const tools = createDefaultExternalTools({ timeoutMs: 1000 });
    expect(typeof tools.fetchWebPage).toBe("function");
  });
});
