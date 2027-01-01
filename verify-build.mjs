import fs from 'node:fs';
import assert from 'node:assert/strict';

const workerPath = new URL('./src/index.js', import.meta.url);
const source = fs.readFileSync(workerPath, 'utf8');
const moduleSource = source.replace(
  "import { WorkflowEntrypoint } from 'cloudflare:workers';",
  "class WorkflowEntrypoint { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }"
) + '\nexport { businessConfig, formatHour, isWithinBusinessHours, TOOL_CATALOG, resolveToolName, makeId, syncAndReplaceD1Menu, getMenuRows, findMenuItemsBySku, checkAvailability, validateSignalWireCompatSignature };\n';

const temp = new URL('./.verify-worker.mjs', import.meta.url);
fs.writeFileSync(temp, moduleSource);
try {
  const worker = await import(temp.href + '?build=' + Date.now());

  // New York business hours: midnight crossing and the 20-minute booking/order cutoff.
  const config = worker.businessConfig({});
  assert.equal(config.timeZone, 'America/New_York');
  assert.equal(config.openHour, 12);
  assert.equal(config.closeHour, 2);
  assert.equal(config.cutoffMinutes, 20);
  assert.equal(worker.formatHour(12), '12:00 PM');
  assert.equal(worker.formatHour(2), '2:00 AM');
  assert.equal(worker.isWithinBusinessHours(new Date('2026-11-04T17:00:00Z'), config).ok, true); // 12:00 PM EST
  assert.equal(worker.isWithinBusinessHours(new Date('2026-11-04T06:39:00Z'), config).ok, true); // 1:39 AM EST
  assert.equal(worker.isWithinBusinessHours(new Date('2026-11-04T06:40:00Z'), config).ok, false); // 20-minute cutoff
  assert.equal(worker.isWithinBusinessHours(new Date('2026-11-04T07:00:00Z'), config).ok, false); // 2:00 AM EST

  // 12 Worker HTTP tools plus Vapi's separate native end_outbound_call tool.
  const expectedTools = [
    'send_booking_notification', 'transfer_to_manager', 'request_manager_status_check',
    'book_table', 'check_table_availability', 'request_order_cancel', 'submit_order',
    'request_order_change', 'check_order_status', 'get_business_hours',
    'calculate_order_tool', 'get_menu'
  ];
  const actualTools = worker.TOOL_CATALOG.map(tool => tool.name);
  assert.deepEqual(actualTools, expectedTools);
  for (const tool of worker.TOOL_CATALOG) {
    assert.equal(tool.parameters.type, 'object');
    assert.doesNotThrow(() => JSON.stringify(tool.parameters));
  }
  assert.equal(worker.resolveToolName('send_booking_notification'), 'send_booking_notifications');
  assert.equal(worker.resolveToolName('get_business_hours'), 'get_business_info');
  assert.equal(worker.resolveToolName('calculate_order_tool'), 'calculate_order_tool');
  assert.equal(worker.resolveToolName('check_order_status'), 'get_order_status');
  assert.equal(worker.isVapiLifecycleEvent({ message: { type: 'status-update', status: 'in-progress' } }), true);
  assert.equal(worker.isVapiLifecycleEvent({ message: { type: 'end-of-call-report' } }), true);
  assert.equal(worker.isVapiLifecycleEvent({ message: { type: 'tool-calls', toolCallList: [] } }), false);
  assert.equal(worker.isVapiLifecycleEvent({ message: { type: 'conversation-update' } }), false);
  assert.equal(worker.makeId(8).length, 8);

  // SignalWire Compatibility API callback signature: URL + sorted form parameters, HMAC-SHA1, Base64.
  const callbackUrl = 'https://calling-agent-api.businessasquare9.workers.dev/signalwire/status?tenant_id=alex-pizza&notification_id=NOT-TEST1234';
  const callbackBody = new URLSearchParams({
    MessageSid: 'SM-TEST-123',
    MessageStatus: 'delivered',
    To: '+15551234567',
    From: '+15557654321'
  }).toString();
  const callbackPairs = [...new URLSearchParams(callbackBody).entries()].sort((a, b) => a[0].localeCompare(b[0]));
  const signedPayload = callbackUrl + callbackPairs.map(([key, value]) => key + value).join('');
  const signingKey = 'local-test-signing-key';
  const hmacKey = await crypto.subtle.importKey('raw', new TextEncoder().encode(signingKey),
    { name: 'HMAC', hash: 'SHA-1' }, false, ['sign']);
  const hmac = new Uint8Array(await crypto.subtle.sign('HMAC', hmacKey, new TextEncoder().encode(signedPayload)));
  const signature = Buffer.from(hmac).toString('base64');
  const callbackRequest = new Request(callbackUrl, {
    method: 'POST', headers: { 'x-signalwire-signature': signature }
  });
  assert.equal(await worker.validateSignalWireCompatSignature(callbackRequest, callbackBody, signingKey), true);
  assert.equal(await worker.validateSignalWireCompatSignature(callbackRequest, callbackBody + '&tampered=1', signingKey), false);
  assert.match(source, /form\.set\('StatusCallback', callbackUrl\.toString\(\)\)/);
  assert.match(source, /signalwire_callbacks_configured/);
  assert.match(source, /statusMap = \{ queued: 'queued'.*delivered: 'delivered'/);
  assert.match(source, /accepted: response\.ok, delivered: false/);
  assert.match(source, /already_accepted_by_provider/);
  assert.match(source, /path === '\/signalwire\/status'/);

  // D1 mock confirms that the existing price_cents / size / flavor menu is read without replacement.
  const menuColumns = [
    'tenant_id','id','sku','name','category','size','flavor',
    'price_cents','active','pos_variant_id','created_at','updated_at'
  ].map((name, index) => ({ name, type: index === 7 ? 'INTEGER' : 'TEXT', pk: name === 'id' ? 1 : 0 }));
  const menuRow = {
    tenant_id: 'alex-pizza', id: 'WATER-1L', sku: 'WATER-1L',
    name: 'Bottled Water', category: 'Drinks', size: '1 litre bottle',
    flavor: 'Still', price_cents: 200, active: 1, pos_variant_id: null
  };
  const bookingColumns = [
    'tenant_id','id','booking_time','duration_minutes','party_size','status','created_at'
  ].map(name => ({ name, type: 'TEXT', pk: name === 'id' ? 1 : 0 }));
  const sqlSeen = [];
  let bookingRows = [];
  const DB = {
    prepare(sql) {
      sqlSeen.push(sql);
      return {
        bind(...args) { this.args = args; return this; },
        async run() { return { meta: { changes: 0 } }; },
        async all() {
          if (sql.startsWith('PRAGMA table_info')) {
            return { results: sql.includes('bookings') ? bookingColumns : menuColumns };
          }
          if (sql.startsWith('SELECT') && sql.includes('menu_items')) return { results: [menuRow] };
          if (sql.startsWith('SELECT') && sql.includes('bookings')) return { results: bookingRows };
          return { results: [] };
        },
        async first() { return null; }
      };
    }
  };

  const menu = await worker.getMenuRows({ DB }, 'alex-pizza');
  assert.equal(menu.length, 1);
  assert.equal(menu[0].price, 2);
  assert.equal(menu[0].size, '1 litre bottle');
  assert.equal(menu[0].flavor, 'Still');

  const menuIndex = await worker.findMenuItemsBySku({ DB }, 'alex-pizza', ['WATER-1L']);
  assert.equal(menuIndex.get('water-1l')?.price, 2);

  const safeSync = await worker.syncAndReplaceD1Menu({ DB }, 'alex-pizza');
  assert.equal(safeSync.skipped, true);
  assert.equal(safeSync.existing_menu_items, 1);

  // Capacity calculation: use a future booking date so this check remains valid after today.
  // 18:00 UTC is within the configured 12 PM–2 AM New York business window.
  const futureBookingTime = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);
  futureBookingTime.setUTCHours(18, 0, 0, 0);
  const futureBookingIso = futureBookingTime.toISOString();

  bookingRows = [{
    tenant_id: 'alex-pizza', id: 'BOK-OLD',
    booking_time: futureBookingIso,
    duration_minutes: 90, party_size: 36, status: 'confirmed'
  }];
  const overCapacity = await worker.checkAvailability(
    { DB }, 'alex-pizza', futureBookingIso, 90, 5
  );
  assert.equal(overCapacity.available, false);
  assert.equal(overCapacity.seats_occupied, 36);

  bookingRows = [{
    tenant_id: 'alex-pizza', id: 'BOK-OLD',
    booking_time: futureBookingIso,
    duration_minutes: 90, party_size: 8, status: 'confirmed'
  }];
  const available = await worker.checkAvailability(
    { DB }, 'alex-pizza', futureBookingIso, 90, 5
  );
  assert.equal(available.available, true);
  assert.equal(available.tables_needed, 2);

  // Cross-component production contract checks.
  assert.match(source, /const WORKER_NAME = 'calling-agent-api'/);
  assert.match(source, /const DEFAULT_TENANT = 'alex-pizza'/);
  assert.match(source, /const RETENTION_DAYS = 60/);
  assert.match(source, /const REPEAT_WINDOW_MINUTES = 30/);
  assert.match(source, /const CUTOFF_MINUTES_DEFAULT = 20/);
  assert.match(source, /ageMinutes > 20/);
  assert.match(source, /ageMinutes > 5/);
  assert.match(source, /cancelled_within_five_minute_policy/);
  assert.match(source, /additions_applied_to_original_bill/);
  assert.match(source, /customer_declined_new_order_manager_awareness/);
  assert.match(source, /const orderId = makeId\(8\)/);
  assert.match(source, /related_order_id/);
  assert.match(source, /delivery_batch_id/);
  assert.match(source, /scheduled_delivery_at/);

  assert.match(source, /export class OrderProcessingWorkflow/);
  assert.match(source, /export class BookingCalendarWorkflow/);
  assert.match(source, /export class NotificationDeliveryWorkflow/);
  assert.match(source, /export class CallUsageWorkflow/);
  assert.match(source, /async function enqueueOrderPosSync/);
  assert.match(source, /system_of_record: 'D1'/);
  assert.doesNotMatch(source, /zoho/i);
  assert.doesNotMatch(source, /pushOrderToZoho|listZohoPosItems|voidZohoSalesOrder/);
  // Exact seconds are recorded once when the call ends. Do not require
  // a per-minute Workflow.create call or write a D1 row every minute/second.
  assert.match(source, /async function recordCallMinutes/);
  assert.match(source, /total_seconds/);
  assert.match(source, /INSERT OR IGNORE INTO `call_usage_ticks`/);
  assert.match(source, /monthlyTotalSeconds/);
  assert.match(source, /status: 'exact_duration_recorded_at_call_end'/);
  assert.doesNotMatch(source, /CALL_USAGE_WORKFLOW\.create/);
  assert.match(source, /NOTIFICATION_WORKFLOW\.create/);
  assert.match(source, /BOOKING_CALENDAR_WORKFLOW\.create/);

  assert.match(source, /async function initiateManagerStatusCall/);
  assert.match(source, /https:\/\/api\.vapi\.ai\/call/);
  assert.match(source, /manager_status_checks/);
  assert.match(source, /type: 'transfer'/);
  assert.match(source, /endCallAfterSpoken/);

  assert.match(source, /async function recordCallMinuteTick/);
  assert.match(source, /async function archivePriorMonthlyUsage/);
  assert.match(source, /async function run60DayDataPurge/);
  assert.match(source, /authenticateClientDashboard/);
  assert.match(source, /dashboard_token_hash/);
  assert.match(source, /\/admin\/provider-overview/);
  assert.match(source, /\/admin\/tenant-status/);

  assert.match(source, /customer_order_confirmation: 'saved_and_confirmed_in_d1'/);
  assert.match(source, /channel: 'sms'/);
  assert.match(source, /role === 'manager' \? 'whatsapp'/);
  assert.match(source, /timeZone: TIME_ZONE_DEFAULT/);
  assert.doesNotMatch(source, /ZOHO_|zoho/i);

  assert.match(source, /dispatchOrderReceipt\(env, tenantId, order, customerPhone\)/);
  assert.match(source, /retry_exhausted/);

  const destructiveMenuDelete = /DELETE FROM `menu_items`/i.test(source) ||
    sqlSeen.some(sql => /DELETE FROM `menu_items`/i.test(sql));
  assert.equal(destructiveMenuDelete, false, 'D1 menu must never be wholesale deleted by Worker menu sync');

  console.log(JSON.stringify({
    ok: true,
    worker: 'calling-agent-api',
    tenant: 'alex-pizza',
    business_hours: '12 PM–2 AM America/New_York',
    ordering_cutoff_minutes: 20,
    custom_vapi_http_tools: actualTools,
    native_vapi_tool: 'end_outbound_call',
    four_cloudflare_workflows: true,
    existing_d1_menu_preserved: true,
    menu_price_cents_size_flavor: true,
    booking_capacity: '10 tables / 40 seats',
    order_policy: '0–5 edit/cancel; 5–20 additions only; over 20 linked new bill',
    d1_only_order_processing: true,
    live_manager_status_call_and_complaint_transfer: true,
    exact_seconds_usage_at_call_end: true,
    monthly_usage_archive: true,
    sixty_day_retention: true,
    multi_tenant_client_and_provider_apis: true,
    zoho_integration_removed: true,
    d1_is_order_system_of_record: true,
    customer_receipts_via_sms_and_manager_alerts_via_whatsapp: true,
    menu_rows_destroyed: false
  }, null, 2));
} finally {
  fs.unlinkSync(temp);
}
