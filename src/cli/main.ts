import { pathToFileURL } from "node:url";

export function formatStartupBanner(): string {
  return [
    "Kokoro core runtime is ready.",
    "Channel and cloud model adapters are wired via createKokoroRuntime(ports, options)."
  ].join(" ");
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  console.log(formatStartupBanner());
}
