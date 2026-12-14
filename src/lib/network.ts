import { lookup } from "node:dns";
import { isIP, type LookupFunction } from "node:net";
import ipaddr from "ipaddr.js";
import { Agent } from "undici";
import { DomainError } from "./errors.js";

function isPublicAddress(address: string): boolean {
  return ipaddr.process(address).range() === "unicast";
}

// Validate the answers used by the socket so a second lookup cannot change the destination.
const lookupPublic: LookupFunction = (hostname, options, callback) => {
  lookup(hostname, { ...options, all: true }, (error, addresses) => {
    if (error) {
      callback(error, []);
      return;
    }
    const first = addresses[0];
    if (!first || addresses.some(({ address }) => !isPublicAddress(address))) {
      callback(new DomainError("error.sourceAddress"), []);
      return;
    }
    if (options.all) {
      callback(null, addresses);
    } else {
      callback(null, first.address, first.family);
    }
  });
};

const dispatcher = new Agent({ connect: { lookup: lookupPublic } });

type SourceOptions = Pick<RequestInit, "headers" | "signal">;

function publicRequest(input: string, options: SourceOptions): Request {
  const url = new URL(input);
  if (
    !["http:", "https:"].includes(url.protocol) ||
    url.username ||
    url.password
  ) {
    throw new DomainError("error.sourceProtocol");
  }
  // IP literals bypass socket lookup and URL retains brackets around IPv6 addresses.
  const hostname = url.hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "");
  if (
    hostname === "localhost" ||
    hostname.endsWith(".local") ||
    (isIP(hostname) && !isPublicAddress(hostname))
  ) {
    throw new DomainError("error.privateAddress");
  }
  const headers = new Headers(options.headers);
  const publicHeaders = new Headers();
  for (const name of ["accept", "user-agent"]) {
    const value = headers.get(name);
    if (value !== null) {
      publicHeaders.set(name, value);
    }
  }

  return new Request(url, {
    headers: publicHeaders,
    credentials: "omit",
    redirect: "manual",
  });
}

export async function safeFetch(
  input: string,
  init: SourceOptions = {},
  redirects = 0,
): Promise<Response> {
  const request = publicRequest(input, init);
  const options = {
    dispatcher,
    signal: init.signal ?? AbortSignal.timeout(30_000),
  };
  let response: Response;
  try {
    response = await fetch(request, options);
  } catch (error) {
    if (error instanceof Error && error.cause instanceof DomainError) {
      throw error.cause;
    }
    throw error;
  }
  if ([301, 302, 303, 307, 308].includes(response.status)) {
    await response.body?.cancel();
    if (redirects >= 6) {
      throw new DomainError("error.sourceRedirectLimit");
    }
    const location = response.headers.get("location");
    if (!location) {
      throw new DomainError("error.redirectDestinationMissing");
    }
    return safeFetch(
      new URL(location, request.url).toString(),
      init,
      redirects + 1,
    );
  }
  return response;
}
