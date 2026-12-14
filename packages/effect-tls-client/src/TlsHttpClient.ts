import {
  Context,
  Effect,
  Exit,
  Inspectable,
  Layer,
  Option,
  Pipeable,
  Schema,
  Scope,
  Stream,
} from "effect";
import {
  Cookies,
  Headers,
  HttpBody,
  HttpClient,
  HttpClientError,
  HttpClientResponse,
  HttpIncomingMessage,
  UrlParams,
} from "effect/http";
import type { HttpClientRequest } from "effect/http/HttpClientRequest";
import type { Socket } from "effect/socket/Socket";
import {
  TlsClient,
  type Pair,
  type RequestBody as TlsRequestBody,
  type RequestOptions as TlsRequestOptions,
  type SessionConfig,
  type TlsResponse,
  type TlsSession,
} from "./TlsClient.js";
import { TlsRequestError } from "./internal/Errors.js";

const NonNegativeInt = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));

export const ResponseMode = Schema.Literals([
  "stream",
  "bytes",
  "text",
  "json",
  "formData",
  "urlParamsBody",
]);
export type ResponseMode = typeof ResponseMode.Type;

/** Per-request options that are specific to the tls-client transport. */
export const RequestOptionsSchema = Schema.Struct({
  timeoutMs: Schema.optionalKey(NonNegativeInt),
  headerOrder: Schema.optionalKey(Schema.Array(Schema.String)),
  hostOverride: Schema.optionalKey(Schema.String),
  responseMode: Schema.optionalKey(ResponseMode),
});
export type RequestOptions = typeof RequestOptionsSchema.Type;

/**
 * Ambient options for `HttpClient` requests sent through tls-client.
 *
 * The standard `HttpClientRequest` remains the source of truth for method,
 * headers and body. This reference only exposes transport-specific controls.
 */
export const RequestOptions = Context.Reference<RequestOptions>(
  "effect-tls-client/TlsHttpClient/RequestOptions",
  { defaultValue: () => ({}) },
);

const transportError = (
  request: HttpClientRequest,
  cause: unknown,
): HttpClientError.HttpClientError =>
  new HttpClientError.HttpClientError({
    reason: new HttpClientError.TransportError({ request, cause }),
  });

const encodeError = (
  request: HttpClientRequest,
  cause: unknown,
): HttpClientError.HttpClientError =>
  new HttpClientError.HttpClientError({
    reason: new HttpClientError.EncodeError({ request, cause }),
  });

const pairsFromHeaders = (headers: Headers.Headers): Array<Pair> =>
  Object.entries(headers).map(([name, value]) => [name, value]);

const hasHeader = (headers: ReadonlyArray<Pair>, name: string): boolean =>
  headers.some(([headerName]) => headerName.toLowerCase() === name);

const combineHeaderPairs = (pairs: ReadonlyArray<Pair>): Array<Pair> => {
  const combined: Array<Pair> = [];
  for (const [name, value] of pairs) {
    const index = combined.findIndex(
      ([existingName]) => existingName.toLowerCase() === name.toLowerCase(),
    );
    if (index === -1) {
      combined.push([name, value]);
    } else {
      const existing = combined[index]!;
      combined[index] = [existing[0], `${existing[1]}, ${value}`];
    }
  }
  return combined;
};

const withBodyHeaders = (
  headers: Array<Pair>,
  body: HttpBody.HttpBody,
): Array<Pair> => {
  if (body._tag !== "Empty" && body._tag !== "FormData") {
    if (body.contentType !== undefined && !hasHeader(headers, "content-type")) {
      headers.push(["content-type", body.contentType]);
    }
    if (
      body.contentLength !== undefined &&
      !hasHeader(headers, "content-length")
    ) {
      headers.push(["content-length", String(body.contentLength)]);
    }
  }
  return headers;
};

const isReadableStream = (
  value: unknown,
): value is ReadableStream<Uint8Array> =>
  typeof ReadableStream !== "undefined" && value instanceof ReadableStream;

const bodyFromRaw = (
  body: HttpBody.Raw,
  request: HttpClientRequest,
): Effect.Effect<TlsRequestBody, HttpClientError.HttpClientError> => {
  const rawBody = body.body;
  if (rawBody instanceof Uint8Array) return Effect.succeed(rawBody);
  if (typeof rawBody === "string") return Effect.succeed(rawBody);
  if (typeof FormData !== "undefined" && rawBody instanceof FormData) {
    return Effect.succeed(rawBody);
  }
  if (
    typeof URLSearchParams !== "undefined" &&
    rawBody instanceof URLSearchParams
  ) {
    return Effect.succeed(rawBody.toString());
  }
  if (rawBody instanceof ArrayBuffer) {
    return Effect.succeed(new Uint8Array(rawBody));
  }
  if (ArrayBuffer.isView(rawBody)) {
    return Effect.succeed(
      new Uint8Array(rawBody.buffer, rawBody.byteOffset, rawBody.byteLength),
    );
  }
  if (isReadableStream(rawBody)) {
    return Effect.succeed(
      Stream.fromReadableStream({
        evaluate: () => rawBody,
        onError: (cause) => cause,
      }),
    );
  }
  if (typeof Blob !== "undefined" && rawBody instanceof Blob) {
    return Effect.tryPromise({
      try: () => rawBody.arrayBuffer(),
      catch: (cause) => encodeError(request, cause),
    }).pipe(Effect.map((bytes) => new Uint8Array(bytes)));
  }
  return Effect.fail(
    encodeError(request, new Error("unsupported Raw HTTP body")),
  );
};

const bodyFromHttpBody = (
  body: HttpBody.HttpBody,
  request: HttpClientRequest,
): Effect.Effect<
  TlsRequestBody | undefined,
  HttpClientError.HttpClientError
> => {
  switch (body._tag) {
    case "Empty":
      return Effect.undefined;
    case "Uint8Array":
      return Effect.succeed(body.body);
    case "Raw":
      return bodyFromRaw(body, request);
    case "FormData":
      return Effect.succeed(body.formData);
    case "Stream":
      return Effect.succeed(body.stream);
  }
};

const awaitAbort = (signal: AbortSignal): Effect.Effect<void> =>
  Effect.callback<void>((resume) => {
    const onAbort = () => resume(Effect.void);
    if (signal.aborted) {
      resume(Effect.void);
      return;
    }
    signal.addEventListener("abort", onAbort, { once: true });
    return Effect.sync(() => signal.removeEventListener("abort", onAbort));
  });

const abortable = <A, E, R>(
  effect: Effect.Effect<A, E, R>,
  signal: AbortSignal,
): Effect.Effect<A, E, R> =>
  signal.aborted
    ? Effect.interrupt
    : Effect.raceFirst(
        effect,
        awaitAbort(signal).pipe(Effect.flatMap(() => Effect.interrupt)),
      );

const concatenate = (chunks: ReadonlyArray<Uint8Array>): Uint8Array => {
  if (chunks.length === 1) {
    const only = chunks[0];
    if (only) return only;
  }
  const length = chunks.reduce((total, chunk) => total + chunk.byteLength, 0);
  const result = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    result.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return result;
};

class TlsHttpResponse
  extends Inspectable.Class
  implements HttpClientResponse.HttpClientResponse, Pipeable.Pipeable
{
  readonly [HttpIncomingMessage.TypeId] = HttpIncomingMessage.TypeId;
  readonly [HttpClientResponse.TypeId] = HttpClientResponse.TypeId;
  readonly url: string;
  readonly headers: Headers.Headers;
  readonly cookies: Cookies.Cookies;
  readonly remoteAddress = Option.none<string>();
  private readonly closeScope: Effect.Effect<void>;
  private arrayBufferBody?: Effect.Effect<
    ArrayBuffer,
    HttpClientError.HttpClientError
  >;
  private textBody?: Effect.Effect<string, HttpClientError.HttpClientError>;
  private jsonBody?: Effect.Effect<
    Schema.Json,
    HttpClientError.HttpClientError
  >;
  private urlParamsBodyValue?: Effect.Effect<
    UrlParams.UrlParams,
    HttpClientError.HttpClientError
  >;
  private formDataBody?: Effect.Effect<
    globalThis.FormData,
    HttpClientError.HttpClientError
  >;

  constructor(
    readonly request: HttpClientRequest,
    private readonly source: TlsResponse,
    private readonly signal: AbortSignal,
    scope: Scope.Closeable,
  ) {
    super();
    this.closeScope = Scope.close(scope, Exit.void);
    this.url = source.url.split("#")[0] ?? source.url;
    this.headers = Headers.fromInput(combineHeaderPairs(source.headers));
    this.cookies = source.cookies;
  }

  get status(): number {
    return this.source.status;
  }

  private decodeError(cause: unknown): HttpClientError.HttpClientError {
    return new HttpClientError.HttpClientError({
      reason: new HttpClientError.DecodeError({
        request: this.request,
        response: this,
        cause,
      }),
    });
  }

  private get hasNoBody(): boolean {
    return (
      this.request.method === "HEAD" ||
      this.status === 204 ||
      this.status === 205 ||
      this.status === 304
    );
  }

  get stream(): Stream.Stream<Uint8Array, HttpClientError.HttpClientError> {
    const body = this.hasNoBody
      ? Stream.fail(
          new HttpClientError.HttpClientError({
            reason: new HttpClientError.EmptyBodyError({
              request: this.request,
              response: this,
              description: "can not read an empty response body",
            }),
          }),
        )
      : this.source.stream.pipe(
          Stream.filter((chunk) => chunk.byteLength > 0),
          Stream.mapError((cause) => this.decodeError(cause)),
          Stream.interruptWhen(awaitAbort(this.signal)),
        );
    return body.pipe(
      Stream.ensuring(this.source.close),
      Stream.ensuring(this.closeScope),
    );
  }

  get arrayBuffer(): Effect.Effect<
    ArrayBuffer,
    HttpClientError.HttpClientError
  > {
    return (this.arrayBufferBody ??= (
      this.hasNoBody
        ? Effect.as(
            Effect.andThen(this.source.close, this.closeScope),
            new ArrayBuffer(0),
          )
        : Effect.map(Stream.runCollect(this.stream), (chunks) => {
            const bytes = concatenate(chunks);
            const result = new ArrayBuffer(bytes.byteLength);
            new Uint8Array(result).set(bytes);
            return result;
          })
    ).pipe(Effect.cached, Effect.runSync));
  }

  get text(): Effect.Effect<string, HttpClientError.HttpClientError> {
    return (this.textBody ??= Effect.map(this.arrayBuffer, (value) =>
      new TextDecoder().decode(value),
    ).pipe(Effect.cached, Effect.runSync));
  }

  get json(): Effect.Effect<Schema.Json, HttpClientError.HttpClientError> {
    return (this.jsonBody ??= Effect.flatMap(this.text, (text) =>
      text === ""
        ? Effect.succeed(null)
        : Schema.decodeEffect(Schema.fromJsonString(Schema.Json))(text).pipe(
            Effect.mapError((cause) => this.decodeError(cause)),
          ),
    ).pipe(Effect.cached, Effect.runSync));
  }

  get urlParamsBody(): Effect.Effect<
    UrlParams.UrlParams,
    HttpClientError.HttpClientError
  > {
    return (this.urlParamsBodyValue ??= Effect.flatMap(this.text, (text) =>
      Effect.try({
        try: () => UrlParams.fromInput(new URLSearchParams(text)),
        catch: (cause) => this.decodeError(cause),
      }),
    ).pipe(Effect.cached, Effect.runSync));
  }

  get formData(): Effect.Effect<
    globalThis.FormData,
    HttpClientError.HttpClientError
  > {
    return (this.formDataBody ??= Effect.flatMap(this.arrayBuffer, (value) =>
      Effect.tryPromise({
        try: () =>
          new globalThis.Response(value, {
            headers: Object.entries(this.headers),
          })
            .formData()
            // undici's FormData type differs from the DOM global one.
            .then((decoded) => {
              const result = new globalThis.FormData();
              decoded.forEach((entry, name) => result.append(name, entry));
              return result;
            }),
        catch: (cause) => this.decodeError(cause),
      }),
    ).pipe(Effect.cached, Effect.runSync));
  }

  get upgrade(): Effect.Effect<Socket, HttpClientError.HttpClientError> {
    return Effect.fail(
      new HttpClientError.HttpClientError({
        reason: new HttpClientError.StatusCodeError({
          request: this.request,
          response: this,
          description:
            "tls-client cannot hand over the connection of an HTTP upgrade",
        }),
      }),
    );
  }

  toJSON(): object {
    return HttpIncomingMessage.inspect(this, {
      _id: "effect/http/HttpClientResponse",
      request: this.request.toJSON(),
      status: this.status,
    });
  }

  pipe() {
    return Pipeable.pipeArguments(this, arguments);
  }
}

const makeClient = (session: TlsSession, profile: string | undefined) =>
  HttpClient.make((request, url, signal, fiber) =>
    Effect.gen(function* () {
      const configured = yield* Schema.decodeEffect(RequestOptionsSchema)(
        fiber.getRef(RequestOptions),
      ).pipe(Effect.mapError((cause) => transportError(request, cause)));
      const body = yield* bodyFromHttpBody(request.body, request);
      const headers = withBodyHeaders(
        pairsFromHeaders(request.headers),
        request.body,
      );
      const options: TlsRequestOptions = {
        method: request.method,
        headers,
        headerOrder: configured.headerOrder ?? headers.map(([name]) => name),
        followRedirects: false,
        ...(configured.timeoutMs === undefined
          ? {}
          : { timeoutMs: configured.timeoutMs }),
        ...(configured.hostOverride === undefined
          ? {}
          : { hostOverride: configured.hostOverride }),
        ...(body === undefined ? {} : { body }),
      };
      const parent = Context.getOption(fiber.context, Scope.Scope);
      if (Option.isNone(parent)) {
        return yield* transportError(
          request,
          new Error("TlsHttpClient requests require an active Scope"),
        );
      }
      // Closed when the body ends, the signal aborts, or the caller's scope closes.
      const scope = yield* Scope.fork(parent.value);
      const closeScope = Scope.close(scope, Exit.void);
      const response = yield* abortable(
        Scope.provide(session.request(url.href, options), scope),
        signal,
      ).pipe(
        Effect.onError(() => closeScope),
        Effect.mapError((cause) =>
          Schema.is(TlsRequestError)(cause) && cause.kind === "Body"
            ? encodeError(request, cause)
            : transportError(request, cause),
        ),
      );
      const context = yield* Effect.context<never>();
      const onAbort = () => {
        Effect.runForkWith(context)(closeScope);
      };
      signal.addEventListener("abort", onAbort, { once: true });
      yield* Scope.addFinalizer(
        scope,
        Effect.sync(() => signal.removeEventListener("abort", onAbort)),
      );
      if (signal.aborted) onAbort();
      yield* Effect.annotateCurrentSpan({
        "tls_client.session": session.id,
        ...(profile === undefined ? {} : { "tls_client.profile": profile }),
        "tls_client.protocol": response.protocol,
      });
      const httpResponse = new TlsHttpResponse(
        request,
        response,
        signal,
        scope,
      );
      if (
        configured.responseMode !== undefined &&
        configured.responseMode !== "stream"
      ) {
        // Buffer without decoding, so status/redirect handling stays
        // independent from body decoding.
        yield* httpResponse.arrayBuffer;
      }
      return httpResponse;
    }),
  );

export const fromSession = (
  session: TlsSession,
): Layer.Layer<HttpClient.HttpClient> =>
  HttpClient.layerMergedContext(Effect.succeed(makeClient(session, undefined)));

export const layer = (config: SessionConfig) =>
  Layer.provide(
    Layer.unwrap(
      Effect.gen(function* () {
        const client = yield* TlsClient;
        const session = yield* client.session(config);
        return HttpClient.layerMergedContext(
          Effect.succeed(
            makeClient(
              session,
              config.profile === undefined ? "custom" : config.profile,
            ),
          ),
        );
      }),
    ),
    TlsClient.layer,
  );
