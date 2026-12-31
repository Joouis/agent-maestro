/** Accept the forwarded origin or the exact link produced by Podium Setup. */
export function devTunnelAddress(input: string) {
  const match =
    /^https:\/\/(([a-z0-9](?:[a-z0-9-]*[a-z0-9])?)-([1-9][0-9]{0,4})\.([a-z0-9]+)\.devtunnels\.ms)(?:\/podium)?\/?$/i.exec(
      input.trim(),
    );
  if (
    !match ||
    match[1].split(".")[0].length > 63 ||
    match[4].length > 63 ||
    Number(match[3]) > 65535
  ) {
    return;
  }
  return {
    origin: "https://" + match[1].toLowerCase(),
    port: Number(match[3]),
    cluster: match[4].toLowerCase(),
  };
}

export function needsTunnelAttention(code?: string): boolean {
  return (
    !!code?.startsWith("tunnel_") &&
    code !== "tunnel_access_unavailable" &&
    code !== "tunnel_offline"
  );
}
