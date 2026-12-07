import { afterEach, describe, expect, it, vi } from "vitest";
import { Esi } from "../src/index";
import { createEsiResponse, getUrlString } from "./helpers";

describe("bufferEsiResponses", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("runs every include before returning the response", async () => {
    const fetchedUrls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        fetchedUrls.push(getUrlString(input));
        return new Response("<p>Included</p>");
      }),
    );
    const { response, request } = createEsiResponse(
      '<p>Before</p><esi:include src="/included" /><p>After</p>',
      "https://example.com/page",
    );

    const result = await new Esi({
      shim: true,
      bufferEsiResponses: true,
    }).parseResponse(response, [request]);

    expect(fetchedUrls).toEqual(["https://example.com/included"]);
    const expectedBody = "<p>Before</p><p>Included</p><p>After</p>";
    expect(result.headers.get("content-length")).toBe(
      String(new TextEncoder().encode(expectedBody).byteLength),
    );
    expect(await result.text()).toBe(expectedBody);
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
      bufferEsiResponses: true,
    }).parseResponse(response, [new Request("https://example.com/page")]);

    expect(result).toBe(response);
  });
});
