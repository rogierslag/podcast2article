import type { LookupAddress } from "node:dns";
import { afterEach, expect, it, vi } from "vitest";
import { safeFetch } from "./network.js";

const answers = vi.hoisted(() => vi.fn<() => LookupAddress[]>());
vi.mock("node:dns", () => ({
  lookup(
    _hostname: string,
    _options: unknown,
    callback: (error: null, addresses: LookupAddress[]) => void,
  ) {
    callback(null, answers());
  },
}));

afterEach(() => {
  answers.mockReset();
  vi.unstubAllGlobals();
});

it.each([
  "127.0.0.1",
  "[::1]",
  "[::ffff:127.0.0.1]",
  "[fe90::1]",
  "localhost.",
  "server.local",
])("rejects %s before issuing a request", async (host) => {
  const request = vi.fn();
  vi.stubGlobal("fetch", request);

  await expect(safeFetch(`http://${host}/`)).rejects.toMatchObject({
    code: "error.privateAddress",
  });
  expect(request).not.toHaveBeenCalled();
});

it("rejects mixed DNS answers at socket connection time", async () => {
  answers.mockReturnValue([
    { address: "8.8.8.8", family: 4 },
    { address: "::ffff:127.0.0.1", family: 6 },
  ]);

  await expect(safeFetch("https://feed.invalid/")).rejects.toMatchObject({
    code: "error.sourceAddress",
  });
  expect(answers).toHaveBeenCalledTimes(1);
});

it("checks redirect destinations before following them", async () => {
  const request = vi
    .fn()
    .mockResolvedValue(Response.redirect("http://10.0.0.1/"));
  vi.stubGlobal("fetch", request);

  await expect(safeFetch("https://feed.invalid/")).rejects.toMatchObject({
    code: "error.privateAddress",
  });
  expect(request).toHaveBeenCalledTimes(1);
});

it("rejects credentials in redirect targets", async () => {
  const request = vi
    .fn()
    .mockResolvedValue(
      Response.redirect("https://user:password@feed.invalid/rss"),
    );
  vi.stubGlobal("fetch", request);

  await expect(safeFetch("https://feed.invalid/")).rejects.toMatchObject({
    code: "error.sourceProtocol",
  });
  expect(request).toHaveBeenCalledTimes(1);
});

it("only sends public source headers on the initial request and redirects", async () => {
  const requests: Request[] = [];
  vi.stubGlobal("fetch", async (request: Request) => {
    requests.push(request);
    return requests.length === 1
      ? Response.redirect("https://cdn.invalid/audio")
      : new Response("ok");
  });

  await safeFetch("https://feed.invalid/", {
    headers: {
      Accept: "audio/mpeg",
      "User-Agent": "Podcast2Article",
      Authorization: "private",
      Cookie: "session=test",
      Host: "other.invalid",
    },
  });

  expect(requests.map((request) => request.url)).toEqual([
    "https://feed.invalid/",
    "https://cdn.invalid/audio",
  ]);
  for (const request of requests) {
    expect(request.redirect).toBe("manual");
    expect(request.credentials).toBe("omit");
    expect(Object.fromEntries(request.headers)).toEqual({
      accept: "audio/mpeg",
      "user-agent": "Podcast2Article",
    });
  }
});
