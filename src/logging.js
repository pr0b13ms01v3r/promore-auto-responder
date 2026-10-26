export const LOG_VERSION = "202610270244";

export function log(event, details = {}, level = "log") {
  console[level](JSON.stringify({ version: LOG_VERSION, event, ...details }));
}
