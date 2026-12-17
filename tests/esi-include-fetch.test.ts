import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { Esi, type EsiErrorContext } from "../src/index";
import { createEsiResponse, getUrlString } from "./helpers";

describe("ESI include fetch", () => {
  beforeEach(() => {
    vi.stubGlobal("fetch", vi.fn());
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("should call global fetch", async () => {
    const html =
      '<html><body><esi:include src="https://example.com/content" /></body></html>';

    const mockFetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = getUrlString(input);
      if (url === "https://example.com/content") {
        return new Response("<p>Fetched content</p>", {
          headers: { "Content-Type": "text/html" },
        });
      }
      return new Response("Not found", { status: 404 });
    });
    globalThis.fetch = mockFetch;

    const esi = new Esi({ shim: true });
    const { response, request } = createEsiResponse(
      html,
      "https://example.com",
    );
    const result = await esi.parseResponse(response, [request]);
    const text = await result.text();

    expect(mockFetch).toHaveBeenCalled();
    expect(text).toContain("<p>Fetched content</p>");
    expect(text).not.toContain("<esi-include");
  });

  it("should pass request with Surrogate-Capability header to fetch", async () => {
    const html =
      '<html><body><esi:include src="https://example.com/content" /></body></html>';

    let capturedRequest: Request | null = null;
    const mockFetch = vi.fn(async (input: RequestInfo | URL) => {
      if (input instanceof Request) {
        capturedRequest = input.clone();
      }
      return new Response("<p>Content</p>", {
        headers: { "Content-Type": "text/html" },
      });
    });
    globalThis.fetch = mockFetch;

    const esi = new Esi({ shim: true });
    const { response, request } = createEsiResponse(
      html,
      "https://example.com",
    );
    const result = await esi.parseResponse(response, [request]);
    await result.text();

    expect(mockFetch).toHaveBeenCalled();
    expect(capturedRequest).not.toBeNull();
    expect(capturedRequest!.url).toBe("https://example.com/content");
    expect(capturedRequest!.headers.get("Surrogate-Capability")).toBe(
      'cloudflare-workers="ESI/1.0"',
    );
  });

  it("should not forward the parent's conditional and range headers to includes", async () => {
    const html = '<html><body><esi:include src="/fragment" /></body></html>';

    let capturedRequest: Request | null = null;
    const mockFetch = vi.fn(async (input: RequestInfo | URL) => {
      capturedRequest = input instanceof Request ? input.clone() : null;
      // A cache answers a request with matching validators with 304 and no body.
      if (capturedRequest?.headers.has("If-Modified-Since")) {
        return new Response(null, { status: 304 });
      }
      if (capturedRequest?.headers.has("Range")) {
        return new Response("<p>Frag", {
          status: 206,
          headers: { "Content-Type": "text/html" },
        });
      }
      return new Response("<p>Fragment</p>", {
        headers: { "Content-Type": "text/html" },
      });
    });
    globalThis.fetch = mockFetch;

    const response = new Response(html, {
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        "Surrogate-Control": 'content="ESI/1.0"',
      },
    });
    const request = new Request("https://example.com/page", {
      headers: {
        "If-Match": '"parent"',
        "If-Modified-Since": "Fri, 04 Dec 2026 16:58:42 GMT",
        "If-None-Match": '"parent"',
        "If-Range": '"parent"',
        "If-Unmodified-Since": "Fri, 04 Dec 2026 16:58:42 GMT",
        Range: "bytes=0-7",
        "X-Parent-Request": "yes",
      },
    });

    const esi = new Esi({ shim: true });
    const result = await esi.parseResponse(response, [request]);
    const text = await result.text();

    expect(text).toContain("<p>Fragment</p>");
    expect(capturedRequest).not.toBeNull();
    expect([...capturedRequest!.headers.keys()]).not.toEqual(
      expect.arrayContaining([expect.stringMatching(/^(if-|range$)/)]),
    );
    expect(capturedRequest!.headers.get("X-Parent-Request")).toBe("yes");
    expect(request.headers.get("If-Modified-Since")).toBe(
      "Fri, 04 Dec 2026 16:58:42 GMT",
    );
  });

  it("should handle errors from fetch", async () => {
    const html =
      '<html><body><esi:include src="https://example.com/error" /></body></html>';

    const mockFetch = vi.fn(async (_input: RequestInfo | URL) => {
      throw new Error("Network error");
    });
    globalThis.fetch = mockFetch;

    const onError = vi.fn((context: EsiErrorContext) => {
      context.element.remove();
    });

    const esi = new Esi({ shim: true, onError });
    const { response, request } = createEsiResponse(
      html,
      "https://example.com",
    );
    const result = await esi.parseResponse(response, [request]);
    const text = await result.text();

    expect(mockFetch).toHaveBeenCalled();
    expect(onError).toHaveBeenCalled();
    const { error } = onError.mock.calls[0][0];
    expect((error as Error).message).toBe("Network error");
    expect(text).not.toContain("<esi-include");
  });

  it("should use custom fetch in ESI includes", async () => {
    const html =
      '<html><body><esi:include src="https://example.com/content" /></body></html>';

    const customFetchHandler = vi.fn(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = getUrlString(input);
        if (url === "https://example.com/content") {
          return new Response("<p>Content</p>", {
            headers: {
              "Content-Type": "text/html",
              "Surrogate-Control": 'content="ESI/1.0"',
            },
          });
        }
        return new Response("Not found", { status: 404 });
      },
    );

    const esi = new Esi({
      shim: true,
      fetch: customFetchHandler,
    });
    const { response, request } = createEsiResponse(
      html,
      "https://example.com",
    );
    const result = await esi.parseResponse(response, [request]);
    const text = await result.text();

    expect(customFetchHandler).toHaveBeenCalled();
    // Verify content was processed
    expect(text).toContain("<p>Content</p>");
    expect(text).not.toContain("<esi-include");
  });
});
