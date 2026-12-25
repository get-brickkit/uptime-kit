/**
 * The receiver's name. Each monitor has its own, because Alertmanager loads no file that names one twice: after a
 * restart it then does not start at all.
 */
export const receiverName = (monitorId: string): string => `wakebird-${monitorId.slice(0, 8)}`;

export const receiversBlock = (url: string, monitorId: string): string => `receivers:
  - name: ${receiverName(monitorId)}
    webhook_configs:
      - url: ${url}
        send_resolved: true
`;
