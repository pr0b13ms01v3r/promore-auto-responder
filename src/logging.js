export const LOG_VERSION = "20261121-customer-post-dedup";

export function log(event, details = {}, level = "log") {
  console[level](JSON.stringify({ version: LOG_VERSION, event, ...details }));
}
