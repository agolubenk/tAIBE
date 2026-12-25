// The key travels to this address, so it has to be encrypted on the way.
export function isHttpsUrl(value: string) {
  return URL.canParse(value) && new URL(value).protocol === "https:";
}

// Scheme, host and port: the API ties a stored key to this part of the address.
export function urlOrigin(value: string) {
  return URL.canParse(value) ? new URL(value).origin : value;
}

export function urlHost(value: string) {
  return URL.canParse(value) ? new URL(value).host : value;
}

// The API sends a point's own fallback models to this address and no other.
export function isOpenRouter(value: string) {
  return urlOrigin(value.trim()) === "https://openrouter.ai";
}
