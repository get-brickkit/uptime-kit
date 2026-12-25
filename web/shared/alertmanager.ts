/** What goes under `receivers:` in alertmanager.yml to send alerts to a monitor. */
export const receiversBlock = (url: string): string => `receivers:
  - name: wakebird
    webhook_configs:
      - url: ${url}
        send_resolved: true
`;
