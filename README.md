# RingCentral App Connect for Google Chrome and Microsoft Edge

[![Build Status](https://github.com/ringcentral/rc-unified-crm-extension/workflows/CI%20Pipeline/badge.svg?branch=main)](https://github.com/ringcentral/rc-unified-crm-extension/actions) [![Coverage](https://codecov.io/gh/ringcentral/rc-unified-crm-extension/branch/main/graph/badge.svg)](https://codecov.io/gh/ringcentral/rc-unified-crm-extension?branch=main) [![Latest release](https://img.shields.io/github/v/release/ringcentral/rc-unified-crm-extension)](https://github.com/ringcentral/rc-unified-crm-extension/releases)

## Looking for user documentation?

Access our end user [documentation](https://ringcentral.github.io/rc-unified-crm-extension/) through the project's Github pages.
## Testing

Run the core package Jest suite from `packages/core`:

```bash
cd packages/core
npm test
```

For focused contract checks during App Connect client/server work, run targeted files, for example:

```bash
npm test -- test/routes/pluginRoutes.test.js test/handlers/plugin.test.js --runInBand
```

Run the App Connect Server E2E smoke suite from the repository root:

```bash
npm run test:e2e
```

## ServiceNow: linking calls to CSM cases

Linking logged calls to Customer Service (CSM) cases is turned on per company and is off by default.

- **Per-company switch:** the `caseLinking` column on the ServiceNow `companies` table. A migration adds it automatically when the server starts (`src/connectors/servicenow-models/migrations.ts`), so no manual database change is needed. To turn it on for a company (Postgres):

  ```sql
  UPDATE companies SET "caseLinking" = true WHERE id = <company id>;
  ```

- **Optional environment variable:** `SERVICENOW_CASE_RECENT_CLOSED_DAYS` (default `3`) sets how many days a closed or resolved case can still receive calls when the contact has no open case.
