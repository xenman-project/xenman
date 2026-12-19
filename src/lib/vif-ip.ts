/**
 * The guest's addresses on one virtual network interface, as XenCenter reads
 * them for its Networking tab (Helpers.FindIpAddresses): every
 * VM_guest_metrics.networks key that starts with "<device>/ip" -- "0/ip",
 * "0/ipv4/0", "0/ipv6/1" -- in key order, each value split on "\n" and "%n",
 * empty pieces and duplicates dropped.
 */
export function vifIpAddresses(networks: Record<string, string> | null | undefined, device: string): string[] {
  if (!networks || !device || !device.trim()) return [];
  const prefix = `${device}/ip`;
  const addresses: string[] = [];
  for (const key of Object.keys(networks).filter((k) => k.startsWith(prefix)).sort()) {
    for (const part of String(networks[key] ?? "").split(/\n|%n/)) {
      if (part && !addresses.includes(part)) addresses.push(part);
    }
  }
  return addresses;
}
