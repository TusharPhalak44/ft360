# P4-01 Known Limitations

- Temporary internal testing UI only (`/workspace/testing`); not the final customer-facing SaaS UI.
- Displays raw JSON responses for rapid inspection of backend contracts and `403`/`400` error payloads.
- Advanced member/role mutations (e.g., ownership transfer, custom role permission matrix editor) are available in `platform-client.ts` and can be wired to additional form controls as needed.
