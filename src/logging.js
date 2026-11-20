export const LOG_VERSION = "20261120-dm-confirmation";

export function log(event, details = {}, level = "log") {
  console[level](JSON.stringify({ version: LOG_VERSION, event, ...details }));
}
