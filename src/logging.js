export const LOG_VERSION = "20261121-exact-link-dedup";

export function log(event, details = {}, level = "log") {
  console[level](JSON.stringify({ version: LOG_VERSION, event, ...details }));
}
