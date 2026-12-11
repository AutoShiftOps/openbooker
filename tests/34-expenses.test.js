// Covers the expense tracker (Inventory screen -> Expenses tab):
//  - recording a purchase linked to a stock item adds the quantity to stock
//    and remembers the unit cost (yesterday's 4 cans of wax);
//  - a purchase that creates a NEW stock item on the fly;
//  - a plain expense with no stock link;
//  - editing the quantity re-adjusts stock by the difference (no double count);
//  - deleting reverses the stock and leaves a tombstone (so cloud sync
//    spreads the delete instead of resurrecting it);
//  - History shows Spent and Profit for the period, and spending by category;
//  - expenses survive a reload and are in the backup file.
const { chromium } = require('playwright');
const assert = require('assert');
const BASE_URL = process.env.BASE_URL || 'http://localhost:8888';
const { bypassGate } = require('./lib/bypassGate');

(async () => {
  const browser = await chromium.launch();
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, acceptDownloads: true });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', e => errors.push('pageerror: ' + e.message));
  page.on('console', msg => { if (msg.type() === 'error') errors.push('console: ' + msg.text()); });

  const day = n => { const x = new Date(); x.setDate(x.getDate() + n); return `${x.getFullYear()}-${String(x.getMonth() + 1).padStart(2, '0')}-${String(x.getDate()).padStart(2, '0')}`; };
  const yesterday = day(-1);

  await page.addInitScript((d) => {
    if (localStorage.getItem('seeded')) return;
    localStorage.setItem('seeded', '1');
    localStorage.setItem('asha_inventory_v1', JSON.stringify([{ id: 'i_wax', name: 'Wax', qty: 2, threshold: 1, unit: 'cans', updatedAt: 0 }]));
    localStorage.setItem('asha_appointments_v1', JSON.stringify([
      { id: 'a1', name: 'Priya Sharma', phone: '416-555-0199', services: ['Waxing'], date: d, time: '10:00', price: '200', paymentMethod: 'Cash', status: 'done' }
    ]));
  }, yesterday);

  await page.goto(BASE_URL + '/index.html', { waitUntil: 'load' });
  await bypassGate(page);

  // Stock tab is still the default; "+ Bought more" opens the expense form with Wax picked
  await page.click('[data-action="goInventory"]');
  await page.waitForSelector('[data-action="buyMore"]');
  await page.click('[data-action="buyMore"][data-id="i_wax"]');
  await page.waitForSelector('#expense-form');
  assert.strictEqual(await page.inputValue('#exp-item'), 'i_wax');

  // 1) 4 cans of wax, yesterday, $48, cash
  await page.fill('#exp-date', yesterday);
  await page.fill('#exp-amount', '48');
  await page.fill('#exp-qty', '4');
  await page.click('[data-action="selectExpensePayment"][data-value="Cash"]');
  await page.fill('#exp-vendor', 'Sally Beauty');
  await page.click('[data-action="saveExpense"]');
  await page.waitForSelector('.toast');
  assert.ok((await page.locator('.toast').textContent()).includes('Wax stock +4'));
  let wax = await page.evaluate(() => state.inventory.find(i => i.id === 'i_wax'));
  assert.strictEqual(wax.qty, 6, '2 on hand + 4 bought');
  assert.strictEqual(wax.lastUnitCost, 12, '$48 / 4 cans');
  const row = await page.locator('.expense-row').first().textContent();
  assert.ok(row.includes('Wax') && row.includes('$48') && row.includes('+4 cans to Wax') && row.includes('Sally Beauty'), row);

  // 2) A purchase that creates a new stock item
  await page.click('[data-action="openExpenseForm"]');
  await page.fill('#exp-amount', '30');
  await page.selectOption('#exp-item', '__new');
  await page.waitForSelector('#exp-new-item');
  await page.fill('#exp-new-item', 'Facial packs');
  await page.fill('#exp-new-unit', 'packs');
  await page.fill('#exp-qty', '10');
  await page.click('[data-action="saveExpense"]');
  await page.waitForTimeout(200);
  const packs = await page.evaluate(() => state.inventory.find(i => i.name === 'Facial packs'));
  assert.ok(packs && packs.qty === 10 && packs.unit === 'packs', 'new stock item created with 10 packs');

  // 3) A plain expense (no stock)
  await page.click('[data-action="openExpenseForm"]');
  await page.fill('#exp-amount', '15.50');
  await page.fill('#exp-description', 'Parking at venue');
  await page.click('[data-action="selectExpenseCategory"][data-value="Travel"]');
  await page.click('[data-action="saveExpense"]');
  await page.waitForTimeout(200);
  assert.strictEqual(await page.evaluate(() => liveExpenses(state.expenses).length), 3);

  // 4) Edit the wax purchase: 4 -> 5 cans -> stock moves by +1 only
  const waxExpenseId = await page.evaluate(() => state.expenses.find(e => e.itemId === 'i_wax').id);
  await page.click(`[data-action="editExpense"][data-id="${waxExpenseId}"]`);
  await page.waitForSelector('#exp-qty');
  await page.fill('#exp-qty', '5');
  await page.fill('#exp-amount', '60');
  await page.click('[data-action="saveExpense"]');
  await page.waitForTimeout(200);
  wax = await page.evaluate(() => state.inventory.find(i => i.id === 'i_wax'));
  assert.strictEqual(wax.qty, 7, '2 + 5 after the edit, not 2 + 4 + 5');

  // 5) History: Spent and Profit for this month
  await page.click('[data-action="goEarnings"]');
  await page.waitForSelector('#profit-row');
  const profit = await page.locator('#profit-row').textContent();
  // revenue 200; spent 60 + 30 + 15.50 = 105.50; profit 94.50 -- only if yesterday is in the default (this month) range
  const sameMonth = yesterday.slice(0, 7) === day(0).slice(0, 7);
  if (sameMonth) {
    assert.ok(profit.includes('$105.50') && profit.includes('$94.50'), 'spent/profit: ' + profit);
    await page.click('[data-action="toggleEarningsSection"][data-value="expenses"]');
    const cats = await page.locator('.list-col').last().textContent();
    assert.ok(cats.includes('Supplies') && cats.includes('$90') && cats.includes('Travel'), cats);
  }

  // 6) Delete reverses stock and leaves a tombstone
  await page.click('[data-action="goInventory"]');
  await page.click('[data-action="setInvTab"][data-value="expenses"]');
  await page.click(`[data-action="editExpense"][data-id="${waxExpenseId}"]`);
  page.once('dialog', d => d.accept());
  await page.click('[data-action="deleteExpense"]');
  await page.waitForTimeout(200);
  wax = await page.evaluate(() => state.inventory.find(i => i.id === 'i_wax'));
  assert.strictEqual(wax.qty, 2, 'deleting takes the 5 cans back off');
  const tomb = await page.evaluate((id) => state.expenses.find(e => e.id === id), waxExpenseId);
  assert.ok(tomb && tomb.deleted === true, 'kept as a deleted tombstone for sync');
  assert.strictEqual(await page.locator('.expense-row').count(), 2);

  // 7) Survives reload; included in the backup file
  await page.reload({ waitUntil: 'load' });
  await bypassGate(page);
  assert.strictEqual(await page.evaluate(() => liveExpenses(state.expenses).length), 2);
  await page.click('[data-action="goSettings"]');
  const [download] = await Promise.all([page.waitForEvent('download'), page.click('[data-action="onExport"]')]);
  const fs = require('fs');
  const backup = JSON.parse(fs.readFileSync(await download.path(), 'utf8'));
  assert.ok(Array.isArray(backup.expenses) && backup.expenses.length === 3, 'backup includes expenses (2 live + 1 tombstone)');

  if (errors.length) throw new Error('Console/page errors detected: ' + JSON.stringify(errors));
  console.log('PASS: 34-expenses');
  await browser.close();
})().catch(e => { console.error('FAIL: 34-expenses —', e.message || e); process.exit(1); });
