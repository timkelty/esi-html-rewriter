import { afterEach, describe, expect, it, vi } from "vitest";
import { Esi } from "../src/index";
import { createEsiResponse, getUrlString } from "./helpers";

const page = '<p>Before</p><esi:include src="/included" /><p>After</p>';
const expectedBody = "<p>Before</p><p>Included</p><p>After</p>";

describe("maxBufferedBytes", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("runs every include before returning a response that fits", async () => {
    const fetchedUrls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        fetchedUrls.push(getUrlString(input));
        return new Response("<p>Included</p>");
      }),
    );
    const { response, request } = createEsiResponse(
      page,
      "https://example.com/page",
    );

    const result = await new Esi({
      shim: true,
      maxBufferedBytes: 1024,
    }).parseResponse(response, [request]);

    expect(fetchedUrls).toEqual(["https://example.com/included"]);
    expect(result.headers.get("content-length")).toBe(
      String(new TextEncoder().encode(expectedBody).byteLength),
    );
    expect(await result.text()).toBe(expectedBody);
  });

  it("streams the whole body when it outgrows the limit", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("<p>Included</p>")),
    );
    const { response, request } = createEsiResponse(
      page,
      "https://example.com/page",
    );

    const result = await new Esi({
      shim: true,
      maxBufferedBytes: 4,
    }).parseResponse(response, [request]);

    expect(result.headers.get("content-length")).toBeNull();
    expect(await result.text()).toBe(expectedBody);
  });

  it("returns before later includes run once the limit is reached", async () => {
    const fetchedUrls: string[] = [];
    const { promise: lateIncludeReleased, resolve: releaseLateInclude } =
      Promise.withResolvers<void>();
    const leadingHtml = `<p>${"x".repeat(64 * 1024)}</p>`;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = getUrlString(input);
        fetchedUrls.push(url);

        if (url.endsWith("/late")) {
          await lateIncludeReleased;
          return new Response("<p>Late</p>");
        }

        return new Response("<p>Early</p>");
      }),
    );
    const { response, request } = createEsiResponse(
      `${leadingHtml}<esi:include src="/early" /><esi:include src="/late" />`,
      "https://example.com/page",
    );

    const result = await new Esi({
      shim: true,
      maxBufferedBytes: 1024,
    }).parseResponse(response, [request]);

    expect(result.headers.get("content-length")).toBeNull();
    expect(fetchedUrls).toEqual(["https://example.com/early"]);

    const body = result.text();
    await vi.waitFor(() =>
      expect(fetchedUrls).toEqual([
        "https://example.com/early",
        "https://example.com/late",
      ]),
    );
    releaseLateInclude();
    expect(await body).toBe(`${leadingHtml}<p>Early</p><p>Late</p>`);
  });

  it("streams the processed body by default", async () => {
    const fetchSpy = vi.fn(async () => new Response("<p>Included</p>"));
    vi.stubGlobal("fetch", fetchSpy);
    const { response, request } = createEsiResponse(
      '<esi:include src="/included" />',
      "https://example.com/page",
    );

    const result = await new Esi({ shim: true }).parseResponse(response, [
      request,
    ]);

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(result.headers.get("content-length")).toBeNull();
    expect(await result.text()).toBe("<p>Included</p>");
  });

  it("returns unprocessed responses unchanged", async () => {
    const response = new Response("<p>Plain</p>", {
      headers: { "Content-Type": "text/html" },
    });

    const result = await new Esi({
      maxBufferedBytes: 1024,
    }).parseResponse(response, [new Request("https://example.com/page")]);

    expect(result).toBe(response);
  });
});
