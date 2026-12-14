import { describe, expect, it } from "@effect/vitest";
import { NodeServices } from "@effect/platform-node";
import { createServer } from "node:http";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConfigProvider, Effect, Layer, Option, Schema } from "effect";
import * as Browser from "../src/browser/index.js";
import { TlsClient } from "../src/index.js";

const bridgePath = process.env["TLS_CLIENT_BRIDGE_PATH"];
const describeLocal =
  bridgePath !== undefined && process.env["TLS_CLIENT_INTEGRATION"] === "1"
    ? describe
    : describe.skip;
const Cookies = Schema.fromJsonString(
  Schema.Array(Schema.Struct({ name: Schema.String, value: Schema.String })),
);

describeLocal("bounded natural script work", () => {
  for (const mode of [
    "cookie",
    "nested",
    "fetch",
    "xhr",
    "expiry",
    "document-failure",
  ] as const) {
    const title =
      mode === "document-failure"
        ? "flushes later document writes after resource failure"
        : `retains unawaited script work: ${mode}`;
    it.live(title, () =>
      Effect.scoped(
        Effect.gen(function* () {
          const paths: Array<string> = [];
          let followCookie = "";
          const server = createServer((request, response) => {
            const route = request.url ?? "/";
            paths.push(route);
            if (route === "/page") {
              response.writeHead(202, { "x-amzn-waf-action": "challenge" });
              response.end(
                mode === "document-failure"
                  ? '<!doctype html><html><head></head><body><script src="/missing.js"></script><script>document.cookie = "late=done; Path=/";</script></body></html>'
                  : "local retention fixture",
              );
            } else if (route === "/late.js") {
              if (mode === "expiry") return; // Hold until evaluation closes the request.
              response.setHeader("content-type", "text/javascript");
              response.end(
                mode === "nested"
                  ? 'document.cookie = "first=done; Path=/"; const next = document.createElement("script"); next.src = "/second.js"; document.head.appendChild(next);'
                  : mode === "fetch"
                    ? 'fetch("/collector", { method: "POST" }).then(r => r.text()).then(value => { document.cookie = value; });'
                    : mode === "xhr"
                      ? 'const xhr = new XMLHttpRequest(); xhr.open("POST", "/collector"); xhr.onload = () => { document.cookie = xhr.responseText; }; xhr.send();'
                      : 'document.cookie = "late=done; Path=/";',
              );
            } else if (route === "/second.js") {
              response.end('document.cookie = "late=done; Path=/";');
            } else if (route === "/collector") {
              expect(request.method).toBe("POST");
              response.end("late=done; Path=/");
            } else if (route === "/follow") {
              followCookie = request.headers.cookie ?? "";
              response.end("follow-up");
            } else {
              response.writeHead(404);
              response.end();
            }
          });
          const url = yield* Effect.acquireRelease(
            Effect.promise(
              () =>
                new Promise<string>((resolve, reject) => {
                  server.once("error", reject);
                  server.listen(0, "127.0.0.1", () => {
                    const address = server.address();
                    if (address === null || typeof address === "string") {
                      reject(new Error("fixture address missing"));
                    } else resolve(`http://127.0.0.1:${address.port}`);
                  });
                }),
            ),
            () =>
              Effect.promise(
                () =>
                  new Promise<void>((resolve) => {
                    server.close(() => resolve());
                    server.closeAllConnections();
                  }),
              ),
          );
          const platform = Layer.mergeAll(
            NodeServices.layer,
            ConfigProvider.layer(
              ConfigProvider.fromUnknown({
                TLS_CLIENT_BRIDGE_PATH: bridgePath,
              }),
            ),
          );
          const services = Layer.mergeAll(
            TlsClient.layer.pipe(Layer.provide(platform)),
            Browser.BrowserMock.layer({
              allowedOrigins: [url],
              timeoutMs: 1_000,
            }).pipe(Layer.provide(platform)),
          );
          yield* Effect.gen(function* () {
            const runtime = yield* Browser.BrowserMock;
            let completion = "";
            const browser = yield* Browser.open(
              {
                transport: { profile: "chrome_146", forceHttp1: true },
                identity: Browser.Chrome146Identity,
              },
              {
                scriptRuntime: runtime,
                challengeHandler: (_, context) =>
                  Effect.gen(function* () {
                    if (mode === "document-failure") {
                      const result = yield* Effect.result(
                        context.evaluateDocument(),
                      );
                      expect(result._tag).toBe("Failure");
                      if (result._tag === "Failure") {
                        expect(result.failure._tag).toBe("BrowserScriptError");
                        if (result.failure._tag === "BrowserScriptError")
                          expect(result.failure.reason).toBe(
                            "document script resource load failed",
                          );
                      }
                      completion = "resource failure";
                      return Option.none();
                    }
                    completion = yield* context.evaluateClassic(`
                      if ("__waitForIdle" in globalThis || "__naturalWork" in globalThis) throw new Error("idle hook leaked");
                      const script = document.createElement("script");
                      script.src = "/late.js";
                      ${mode === "cookie" ? 'document.cookie = "root=done; Path=/";' : ""}
                      document.head.appendChild(script);
                      "root finished";
                    `);
                    return Option.none();
                  }),
              },
            );
            const started = performance.now();
            const page = yield* browser.navigate(`${url}/page`);
            expect(completion).toBe(
              mode === "document-failure"
                ? "resource failure"
                : "root finished",
            );
            expect(page.status).toBe(202);
            const cookies = yield* Schema.decodeEffect(Cookies)(
              yield* browser.transport.exportCookies,
            );
            yield* browser.navigate(`${url}/follow`);
            if (mode === "expiry") {
              expect(performance.now() - started).toBeGreaterThan(700);
              expect(performance.now() - started).toBeLessThan(2_000);
              expect(cookies).toEqual([]);
              expect(followCookie).toBe("");
              expect(paths).toEqual(["/page", "/late.js", "/follow"]);
            } else {
              expect(cookies).toContainEqual({ name: "late", value: "done" });
              expect(followCookie).toContain("late=done");
              if (mode === "document-failure")
                expect(paths).toEqual(["/page", "/missing.js", "/follow"]);
              if (mode === "cookie") {
                expect(cookies).toContainEqual({
                  name: "root",
                  value: "done",
                });
                expect(followCookie).toContain("root=done");
              }
              if (mode === "nested") {
                expect(cookies).toContainEqual({
                  name: "first",
                  value: "done",
                });
                expect(paths).toContain("/second.js");
              }
              if (mode === "fetch" || mode === "xhr")
                expect(paths).toContain("/collector");
            }
          }).pipe(Effect.provide(services));
        }),
      ),
    );
  }
});

describe("isolated realm completion", () => {
  for (const mode of ["classic", "async"] as const) {
    for (const mutation of ["species", "constructor"] as const) {
      it.live(
        `keeps Promise ${mutation} capability executors guest-local: ${mode}`,
        () =>
          Effect.gen(function* () {
            const runtime = yield* Browser.BrowserMock;
            const result = yield* Browser.runBoundedScript(
              runtime,
              `
          const NativePromise = Promise;
          function Species(executor) {
            const visibility = executor.constructor("return typeof process")();
            if (visibility !== "undefined") document.cookie = "exposure=" + visibility;
            return new NativePromise(executor);
          }
          ${mutation === "constructor" ? "Promise.prototype.constructor = { [Symbol.species]: Species };" : "Object.defineProperty(Promise, Symbol.species, { value: Species });"}
          ${mode === "async" ? 'return "done";' : '"done";'}
        `,
              {
                url: "https://allowed.test/page",
                cookie: "",
                userAgent: "fixture",
              },
              undefined,
              mode,
            );
            expect(result.value).toBe("done");
            expect(result.setCookies).toEqual([]);
          }).pipe(
            Effect.provide(
              Browser.BrowserMock.layer().pipe(
                Layer.provide(NodeServices.layer),
              ),
            ),
          ),
      );
    }
  }

  for (const mode of ["classic", "async"] as const) {
    it.live(`bounds infinite Promise reactions in ${mode} execution`, () =>
      Effect.gen(function* () {
        const runtime = yield* Browser.BrowserMock;
        const started = performance.now();
        const result = yield* Effect.result(
          Browser.runBoundedScript(
            runtime,
            "function again() { Promise.resolve().then(again); } again();",
            undefined,
            undefined,
            mode,
          ),
        );
        expect(result._tag).toBe("Failure");
        expect(performance.now() - started).toBeLessThan(2000);
      }).pipe(
        Effect.provide(
          Browser.BrowserMock.layer({ timeoutMs: 500 }).pipe(
            Layer.provide(NodeServices.layer),
          ),
        ),
      ),
    );
  }

  for (const behavior of ["throw", "loop"] as const) {
    for (const mode of ["classic", "async"] as const) {
      it.live(`bounds ${behavior}ing guest species in ${mode} completion`, () =>
        Effect.gen(function* () {
          const runtime = yield* Browser.BrowserMock;
          const started = performance.now();
          const result = yield* Effect.result(
            Browser.runBoundedScript(
              runtime,
              `
            Object.defineProperty(Promise, Symbol.species, { get() {
              ${behavior === "throw" ? 'throw "authored species failure";' : "while (true) {}"}
            } });
            ${mode === "async" ? 'return "done";' : '"done";'}
          `,
              {
                url: "https://allowed.test/page",
                cookie: "",
                userAgent: "fixture",
              },
              undefined,
              mode,
            ),
          );
          expect(result._tag).toBe("Failure");
          expect(performance.now() - started).toBeLessThan(2000);
        }).pipe(
          Effect.provide(
            Browser.BrowserMock.layer({ timeoutMs: 500 }).pipe(
              Layer.provide(NodeServices.layer),
            ),
          ),
        ),
      );
    }
  }

  it.live("dispatches a native crypto rejection as a guest-local failure", () =>
    Effect.gen(function* () {
      const runtime = yield* Browser.BrowserMock;
      const result = yield* runtime.evaluate(
        `
        const key = await crypto.subtle.importKey("raw", new Uint8Array(16), { name: "AES-GCM" }, false, ["encrypt"]);
        try {
          // A maximum-size IV passes the guest's input boundary but is rejected by native AES-GCM (Node: OperationError for IV > 128 bytes; 0-byte IV is rejected locally).
          await crypto.subtle.encrypt({ name: "AES-GCM", iv: new Uint8Array(65536) }, key, new Uint8Array());
          return "unexpected success";
        } catch (failure) { return failure instanceof Error ? "local rejection" : "foreign rejection"; }
      `,
        { url: "https://allowed.test/page", cookie: "", userAgent: "fixture" },
      );
      expect(result.value).toBe("local rejection");
    }).pipe(
      Effect.provide(
        Browser.BrowserMock.layer().pipe(Layer.provide(NodeServices.layer)),
      ),
    ),
  );

  it.live(
    "awaits a reviewed frame thenable that schedules Promise reactions",
    () =>
      Effect.gen(function* () {
        const runtime = yield* Browser.BrowserMock;
        const result = yield* runtime.evaluate(
          `const frame = document.createElement("iframe"); frame.src = "/frame";
         return await new Promise(resolve => {
           frame.onload = () => resolve("loaded");
           frame.onerror = () => resolve("failed");
           document.body.appendChild(frame);
         });`,
          {
            url: "https://allowed.test/page",
            cookie: "",
            userAgent: "fixture",
          },
          {
            request: () => Effect.die("unexpected request"),
            setCookie: () => Effect.die("unexpected write"),
            loadFrame: (url) =>
              Effect.succeed({
                parentUrl: "https://allowed.test/page",
                url,
                origin: "https://allowed.test",
                status: 200,
                headers: [],
                cookie: null,
                scripts: [
                  `var speciesCalls = 0;
                   const NativePromise = Promise;
                   Object.defineProperty(Promise, Symbol.species, { value: function Species(executor) {
                     if (executor.constructor("return typeof process")() !== "undefined") throw "foreign executor";
                     speciesCalls++;
                     return new NativePromise(executor);
                   } });
                   ({ then(resolve) { Promise.resolve().then(() => resolve()); } });`,
                  'if (speciesCalls === 0) throw "species not exercised";',
                ],
              }),
          },
        );
        expect(result.value).toBe("loaded");
      }).pipe(
        Effect.provide(
          Browser.BrowserMock.layer({
            allowedOrigins: ["https://allowed.test"],
          }).pipe(Layer.provide(NodeServices.layer)),
        ),
      ),
  );
});

describe("natural timer retention", () => {
  const services = Browser.BrowserMock.layer({ timeoutMs: 500 }).pipe(
    Layer.provide(NodeServices.layer),
  );
  for (const mode of ["nested", "cleared", "interval", "failure"] as const) {
    it.live(`handles ${mode} timers after classic completion`, () =>
      Effect.gen(function* () {
        const runtime = yield* Browser.BrowserMock;
        const started = performance.now();
        const result = yield* Effect.result(
          Browser.runBoundedScript(
            runtime,
            mode === "failure"
              ? 'setInterval(() => {}, 100); throw new Error("root failed");'
              : mode === "interval"
                ? `new Promise((resolve) => {
                    let written = false;
                    // Await one write, but leave the interval pending for retention.
                    setInterval(() => {
                      if (written) return;
                      document.cookie = "timer=done";
                      written = true;
                      resolve("done");
                    }, 100);
                  });`
                : mode === "cleared"
                  ? 'const timer = setTimeout(() => { document.cookie = "unexpected=yes"; }, 1000); clearTimeout(timer); "done";'
                  : 'setTimeout(() => { setTimeout(() => { document.cookie = "timer=done"; }, 10); }, 10); "done";',
            {
              url: "https://allowed.test/page",
              cookie: "",
              userAgent: "fixture",
            },
            undefined,
            "classic",
          ),
        );
        if (mode === "failure") {
          expect(result._tag).toBe("Failure");
          if (result._tag === "Failure")
            expect(result.failure).toMatchObject({ reason: "root failed" });
          expect(performance.now() - started).toBeLessThan(350);
        } else {
          expect(result._tag).toBe("Success");
          if (result._tag === "Success") {
            expect(result.success.value).toBe("done");
            expect(result.success.setCookies).toEqual(
              mode === "cleared"
                ? []
                : mode === "interval"
                  ? ["timer=done"]
                  : expect.arrayContaining(["timer=done"]),
            );
          }
          if (mode === "interval")
            expect(performance.now() - started).toBeGreaterThan(350);
          if (mode === "cleared")
            expect(performance.now() - started).toBeLessThan(350);
        }
      }).pipe(Effect.provide(services)),
    );
  }
});

describe("shared evaluation deadline", () => {
  for (const mode of ["classic", "async", "document"] as const) {
    it.live(
      `expires retained work after delayed startup: ${mode}`,
      () =>
        Effect.scoped(
          Effect.gen(function* () {
            const directory = yield* Effect.acquireRelease(
              Effect.promise(() =>
                mkdtemp(join(tmpdir(), "browser-deadline-")),
              ),
              (directory) =>
                Effect.promise(() =>
                  rm(directory, { recursive: true, force: true }),
                ),
            );
            const executable = join(directory, "delayed-node");
            yield* Effect.promise(() =>
              writeFile(executable, '#!/bin/sh\nsleep 0.25\nexec node "$@"\n'),
            );
            yield* Effect.promise(() => chmod(executable, 0o700));
            yield* Effect.gen(function* () {
              const runtime = yield* Browser.BrowserMock;
              const source = 'setInterval(() => {}, 100); "done";';
              const started = performance.now();
              const result = yield* Browser.runBoundedScript(
                runtime,
                mode === "async"
                  ? 'setInterval(() => {}, 100); return "done";'
                  : mode === "document"
                    ? ""
                    : source,
                {
                  url: "https://allowed.test/page",
                  cookie: "",
                  userAgent: "fixture",
                  ...(mode === "document"
                    ? {
                        document: `<!doctype html><html><head><script>${source}</script></head><body></body></html>`,
                      }
                    : {}),
                },
                undefined,
                mode,
              );
              expect(result.value).toBe(mode === "document" ? "" : "done");
              expect(performance.now() - started).toBeGreaterThan(2500);
              expect(performance.now() - started).toBeLessThan(3000);
            }).pipe(
              Effect.provide(
                Browser.BrowserMock.layer({ executable, timeoutMs: 3000 }).pipe(
                  Layer.provide(NodeServices.layer),
                ),
              ),
            );
          }),
        ),
      { timeout: 5000 },
    );
  }
  for (const source of ["new Promise(() => {});", "while (true) {}"] as const) {
    it.live(`still fails unfinished execution: ${source}`, () =>
      Effect.gen(function* () {
        const runtime = yield* Browser.BrowserMock;
        const result = yield* Effect.result(
          Browser.runBoundedScript(
            runtime,
            source,
            undefined,
            undefined,
            "classic",
          ),
        );
        expect(result._tag).toBe("Failure");
        if (result._tag === "Failure")
          expect(result.failure.reason).toMatch(/timed out/);
      }).pipe(
        Effect.provide(
          Browser.BrowserMock.layer({ timeoutMs: 500 }).pipe(
            Layer.provide(NodeServices.layer),
          ),
        ),
      ),
    );
  }
});
