import { serializeError } from "serialize-error";

const PARENT_ONLY_REQUEST_HEADERS = [
  "If-Match",
  "If-Modified-Since",
  "If-None-Match",
  "If-Range",
  "If-Unmodified-Since",
  "Range",
];

function hasEsiSurrogateControl(
  response: Response,
  headerName: string,
): boolean {
  const surrogateControl = response.headers.get(headerName);
  if (!surrogateControl) {
    return false;
  }

  return /content\s*=\s*"ESI\/1\.0"/i.test(surrogateControl);
}

function hasAllowedContentType(
  response: Response,
  allowedContentTypes: string[],
): boolean {
  const contentType = response.headers.get("Content-Type");
  if (!contentType) {
    return false;
  }

  const mimeType = contentType.split(";")[0].trim().toLowerCase();

  return allowedContentTypes.some(
    (allowed) => allowed.toLowerCase() === mimeType,
  );
}

function addSurrogateCapability(
  request: Request,
  capabilityToken: string = "ESI/1.0",
): Request {
  const clonedRequest = request.clone();
  const headers = new Headers(clonedRequest.headers);

  const existing = headers.get("Surrogate-Capability");
  const capability = `cloudflare-workers="${capabilityToken}"`;

  if (existing) {
    headers.set("Surrogate-Capability", `${existing}, ${capability}`);
  } else {
    headers.set("Surrogate-Capability", capability);
  }

  return new Request(clonedRequest, { headers });
}

function matchesUrlPattern(url: string, patterns: URLPattern[]): boolean {
  try {
    const urlObj = new URL(url);
    return patterns.some((pattern) => pattern.test(urlObj));
  } catch {
    return false;
  }
}

function shouldDelegateToSurrogate(
  request: Request,
  surrogateDelegation: boolean | string[],
): boolean {
  if (!surrogateDelegation) {
    return false;
  }

  const surrogateCapability = request.headers.get("Surrogate-Capability");
  if (!surrogateCapability || !/ESI\/1\.0/i.test(surrogateCapability)) {
    return false;
  }

  if (Array.isArray(surrogateDelegation)) {
    const cfConnectingIp = request.headers.get("CF-Connecting-IP");
    return (
      cfConnectingIp !== null && surrogateDelegation.includes(cfConnectingIp)
    );
  }

  return true;
}

function shimEsiTags(html: string, tag: string): string {
  return html
    .replace(/<esi:include\s+([^>]*?)\s*\/>/gi, `<${tag} $1></${tag}>`)
    .replace(/<esi:include\s+([^>]*?)>/gi, `<${tag} $1>`)
    .replace(/<\/esi:include>/gi, `</${tag}>`);
}

async function bufferResponse(
  response: Response,
  maxBufferedBytes: number,
): Promise<Response> {
  const reader = response.body!.getReader();
  const bufferedChunks: Uint8Array[] = [];
  let bufferedByteLength = 0;

  while (bufferedByteLength <= maxBufferedBytes) {
    const { done, value } = await reader.read();

    if (done) {
      const bufferedResponse = new Response(
        concatChunks(bufferedChunks, bufferedByteLength),
        response,
      );
      bufferedResponse.headers.set(
        "content-length",
        String(bufferedByteLength),
      );

      return bufferedResponse;
    }

    bufferedChunks.push(value);
    bufferedByteLength += value.byteLength;
  }

  // Copy from the caller's async context, so includes keep its context.
  const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
  void streamRemainingChunks(bufferedChunks, reader, writable.getWriter());

  return new Response(readable, response);
}

async function streamRemainingChunks(
  bufferedChunks: Uint8Array[],
  reader: ReadableStreamDefaultReader<Uint8Array>,
  writer: WritableStreamDefaultWriter<Uint8Array>,
): Promise<void> {
  writer.closed.catch((error: unknown) => reader.cancel(error).catch(() => {}));

  try {
    for (const chunk of bufferedChunks) {
      await writer.write(chunk);
    }

    for (;;) {
      const { done, value } = await reader.read();

      if (done) {
        break;
      }

      await writer.write(value);
    }

    await writer.close();
  } catch (error) {
    await reader.cancel(error).catch(() => {});
    await writer.abort(error).catch(() => {});
  }
}

function concatChunks(chunks: Uint8Array[], byteLength: number): Uint8Array {
  const bytes = new Uint8Array(byteLength);
  let offset = 0;

  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }

  return bytes;
}

function log(value: unknown, level: "error" | "warn" | "info" | "log" = "log") {
  console[level]("[esi-html-rewriter]", serializeError(value));
}

export interface EsiOptions {
  contentTypes: string[];
  maxDepth: number;
  allowedUrlPatterns: URLPattern[];
  shim: boolean;
  maxBufferedBytes: number;
  onError?: (context: EsiErrorContext) => void;
  /**
   * Surrogate Delegation - if true and the request has valid Surrogate-Capability headers
   * indicating a downstream surrogate can handle ESI, the response will be returned without processing.
   * If an array of strings, each string is treated as an IP address. Delegation only occurs if
   * the connecting IP (CF-Connecting-IP) matches one of the provided IPs.
   */
  surrogateDelegation?: boolean | string[];
  /**
   * Name of the header that the library will check for Surrogate-Control.
   * We allow customization as Cloudflare prioritizes Surrogate-Control over Cache-Control.
   * @default "Surrogate-Control"
   */
  surrogateControlHeader?: string;
  /**
   * Custom fetch function to override the default global fetch.
   * @default Uses global fetch
   */
  fetch?: typeof fetch;
}

export interface EsiErrorContext {
  error: unknown;
  element: Element;
  source: Response;
  request: Request | null;
  response: Response | null;
}

export class Esi {
  public readonly contentTypes: string[];
  public readonly maxDepth: number;
  public readonly allowedUrlPatterns: URLPattern[];
  public readonly shim: boolean;
  public readonly maxBufferedBytes: number;
  private readonly onError: (context: EsiErrorContext) => void;
  private readonly surrogateDelegation: boolean | string[];
  private readonly surrogateControlHeader: string;
  private readonly fetch: typeof fetch;

  constructor(options: Partial<EsiOptions> = {}) {
    this.maxDepth = options.maxDepth ?? 5;
    this.contentTypes = options.contentTypes ?? ["text/html", "text/plain"];
    this.allowedUrlPatterns = options.allowedUrlPatterns ?? [new URLPattern()];
    this.shim = options.shim ?? false;
    this.maxBufferedBytes = options.maxBufferedBytes ?? 0;
    this.surrogateDelegation = options.surrogateDelegation ?? false;
    this.surrogateControlHeader =
      options.surrogateControlHeader ?? "Surrogate-Control";
    this.fetch = options.fetch ?? fetch;
    this.onError =
      options.onError ??
      ((context: EsiErrorContext) => {
        context.element.remove();
        log(context.error);
      });
  }

  async parseResponse(
    response: Response,
    context: Request[] = [],
  ): Promise<Response> {
    const parentRequest = context[context.length - 1];

    if (!parentRequest) {
      throw new Error("Request context is required");
    }

    // Subtract the initial request
    const nestedDepth = context.length - 1;

    if (nestedDepth > this.maxDepth) {
      return response;
    }

    if (
      !response.body ||
      shouldDelegateToSurrogate(parentRequest, this.surrogateDelegation) ||
      !hasEsiSurrogateControl(response, this.surrogateControlHeader) ||
      !hasAllowedContentType(response, this.contentTypes)
    ) {
      return response;
    }

    let responseToParse = response.clone();
    let selector = "esi:include";

    if (this.shim) {
      selector = "esi-include";

      // Ensure we have a consumable body for parsing
      responseToParse = new Response(
        shimEsiTags(await responseToParse.text(), selector),
        response,
      );
    }

    const transformedResponse = new HTMLRewriter()
      .on(selector, {
        element: async (element: Element) => {
          let esiRequest: Request | null = null;
          let esiResponse: Response | null = null;

          try {
            const src = element.getAttribute("src");

            if (!src) {
              throw new Error("ESI include src attribute is required");
            }

            const esiUrl = new URL(src, parentRequest.url);
            const isSameOrigin =
              new URL(parentRequest.url).origin === esiUrl.origin;
            const headers = isSameOrigin
              ? new Headers(parentRequest.headers)
              : new Headers();
            // The parent's validators and range describe the parent, so an
            // include would answer 304 with no body or 206 with part of one.
            for (const header of PARENT_ONLY_REQUEST_HEADERS) {
              headers.delete(header);
            }
            esiRequest = new Request(esiUrl, {
              headers,
            });

            if (!matchesUrlPattern(esiRequest.url, this.allowedUrlPatterns)) {
              throw new Error("ESI include URL not allowed", {
                cause: { url: esiRequest.url },
              });
            }

            esiResponse = await this.handleRequest(esiRequest, context);

            if (!esiResponse.ok) {
              throw new Error("ESI include response not OK", {
                cause: {
                  request: {
                    url: esiRequest.url,
                    headers: esiRequest.headers.entries(),
                  },
                  response: {
                    status: esiResponse.status,
                    headers: esiResponse.headers.entries(),
                  },
                },
              });
            }

            element.replace(await esiResponse.text(), { html: true });
          } catch (error) {
            this.onError({
              error,
              element,
              source: response,
              request: esiRequest,
              response: esiResponse,
            });
          }
        },
      })
      .transform(responseToParse);

    // Modify headers after ESI processing
    // Set Cache-Control to prevent caching of dynamically assembled content
    transformedResponse.headers.set("Cache-Control", "private, max-age=0");

    // Remove cache validation headers that are no longer valid after ESI processing
    transformedResponse.headers.delete("Last-Modified");
    transformedResponse.headers.delete("ETag");
    transformedResponse.headers.delete("content-length");

    // Remove Surrogate-Control header as it's an internal processing directive
    transformedResponse.headers.delete(this.surrogateControlHeader);

    if (this.maxBufferedBytes <= 0 || !transformedResponse.body) {
      return transformedResponse;
    }

    return bufferResponse(transformedResponse, this.maxBufferedBytes);
  }

  async handleRequest(
    request: Request,
    context: Request[] = [],
  ): Promise<Response> {
    const requestWithCapability = addSurrogateCapability(request);
    const response = await this.fetch(requestWithCapability);
    return this.parseResponse(response, [...context, request]);
  }
}
