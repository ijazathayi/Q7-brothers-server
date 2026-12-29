// Order confirmation email. It uses the Resend HTTP API, so no extra npm package is needed.
// Set RESEND_API_KEY and EMAIL_FROM in backend/.env (or in the host environment) to turn it on.
// Without a key, the order still works and the server logs that the email was skipped.

const PAYMENT_LABELS = {
  COD: 'Cash on Delivery',
  UPI: 'UPI / QR',
  CARD: 'Card Payment'
};

function esc(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function paymentLabel(method) {
  const key = String(method || 'COD').trim().toUpperCase();
  return PAYMENT_LABELS[key] || String(method || 'Cash on Delivery');
}

export function formatOrderDate(value) {
  const d = value ? new Date(value) : new Date();
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleString('en-IN', {
    timeZone: 'Asia/Kolkata',
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    hour12: true
  });
}

export function isOrderEmailConfigured() {
  return Boolean(String(process.env.RESEND_API_KEY || '').trim());
}

function storefrontBase(settings = {}) {
  const raw = process.env.STOREFRONT_URL || 'https://q7-brothers.vercel.app';
  return String(raw).trim().replace(/\/+$/, '');
}

export function buildOrderEmail(order, settings = {}) {
  const brand = settings.brand_name || 'Q7 Brothers';
  const sym = settings.currency_symbol || '₹';
  const money = (n) => `${sym}${Number(n || 0).toLocaleString('en-IN', { maximumFractionDigits: 2 })}`;
  const items = Array.isArray(order.items) ? order.items : [];
  const date = formatOrderDate(order.created_at);
  const payment = paymentLabel(order.payment_method);
  const accountUrl = `${storefrontBase(settings)}/account.html`;
  const supportEmail = settings.contact_email || '';
  const supportPhone = settings.contact_phone || '';

  const subject = `Order ${order.order_number} confirmed - ${brand}`;

  const totalsRows = [
    ['Subtotal', money(order.subtotal)],
    ...(Number(order.discount) > 0 ? [['Discount', `-${money(order.discount)}`]] : []),
    ['Shipping', Number(order.shipping) > 0 ? money(order.shipping) : 'Free'],
    ...(Number(order.tax) > 0 ? [['Tax', money(order.tax)]] : []),
    ['Total', money(order.total)]
  ];

  const itemRowsHtml = items.map((i) => `
    <tr>
      <td style="padding:10px 0;border-bottom:1px solid #ececef;font-size:14px;color:#111;vertical-align:top;">
        <strong>${esc(i.product_name)}</strong><br>
        <span style="font-size:12px;color:#666;">Size ${esc(i.size)} &bull; ${esc(i.color)} &bull; Qty ${Number(i.qty) || 1}</span>
      </td>
      <td style="padding:10px 0;border-bottom:1px solid #ececef;font-size:14px;color:#111;text-align:right;white-space:nowrap;vertical-align:top;">${esc(money(i.line_total))}</td>
    </tr>`).join('');

  const totalsHtml = totalsRows.map(([label, value], idx) => {
    const isTotal = idx === totalsRows.length - 1;
    return `
      <tr>
        <td style="padding:${isTotal ? '10px 0 0' : '4px 0'};font-size:${isTotal ? '16px' : '13px'};font-weight:${isTotal ? 'bold' : 'normal'};color:${isTotal ? '#111' : '#666'};">${esc(label)}</td>
        <td style="padding:${isTotal ? '10px 0 0' : '4px 0'};font-size:${isTotal ? '16px' : '13px'};font-weight:${isTotal ? 'bold' : 'normal'};color:#111;text-align:right;">${esc(value)}</td>
      </tr>`;
  }).join('');

  const addressLine2 = [order.city, order.state].filter(Boolean).join(', ');
  const addressLine3 = order.postal_code ? `PIN ${order.postal_code}` : '';

  const html = `<!DOCTYPE html>
<html lang="en">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"></head>
<body style="margin:0;padding:0;background:#f4f4f5;">
  <div style="background:#f4f4f5;padding:24px 12px;font-family:Arial,Helvetica,sans-serif;">
    <div style="max-width:600px;margin:0 auto;background:#ffffff;border-radius:12px;overflow:hidden;border:1px solid #e4e4e7;">
      <div style="background:#09090b;padding:22px 26px;">
        <div style="font-size:22px;font-weight:bold;letter-spacing:2px;color:#e8b838;text-transform:uppercase;">${esc(brand)}</div>
        <div style="font-size:12px;color:#a1a1aa;margin-top:4px;">Order Confirmation &bull; Proof of Purchase</div>
      </div>
      <div style="padding:26px;">
        <h1 style="margin:0 0 8px;font-size:22px;color:#111;">Thank you for your order, ${esc(order.customer_name || 'Customer')}!</h1>
        <p style="margin:0 0 18px;font-size:14px;color:#555;line-height:1.5;">We have received your order and it is now being prepared. Keep this email as your proof of purchase.</p>

        <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-collapse:collapse;background:#fafafa;border:1px solid #ececef;border-radius:8px;margin-bottom:20px;">
          <tr>
            <td style="padding:12px 14px;font-size:13px;color:#666;">Order Number</td>
            <td style="padding:12px 14px;font-size:15px;font-weight:bold;color:#111;text-align:right;">${esc(order.order_number)}</td>
          </tr>
          <tr>
            <td style="padding:0 14px 10px;font-size:13px;color:#666;">Order Date</td>
            <td style="padding:0 14px 10px;font-size:13px;color:#111;text-align:right;">${esc(date)}</td>
          </tr>
          <tr>
            <td style="padding:0 14px 10px;font-size:13px;color:#666;">Payment Method</td>
            <td style="padding:0 14px 10px;font-size:13px;color:#111;text-align:right;">${esc(payment)}</td>
          </tr>
          <tr>
            <td style="padding:0 14px 12px;font-size:13px;color:#666;">Status</td>
            <td style="padding:0 14px 12px;font-size:13px;color:#111;text-align:right;text-transform:uppercase;">${esc(order.status || 'pending')}</td>
          </tr>
        </table>

        <h2 style="margin:0 0 6px;font-size:16px;color:#111;">Items</h2>
        <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-collapse:collapse;margin-bottom:10px;">
          ${itemRowsHtml}
        </table>
        <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-collapse:collapse;margin-bottom:22px;">
          ${totalsHtml}
        </table>

        <h2 style="margin:0 0 6px;font-size:16px;color:#111;">Delivery Address</h2>
        <p style="margin:0 0 22px;font-size:13px;color:#555;line-height:1.6;">
          <strong style="color:#111;">${esc(order.customer_name || '')}</strong><br>
          ${esc(order.address || '')}<br>
          ${esc(addressLine2)}${addressLine3 ? `<br>${esc(addressLine3)}` : ''}<br>
          Phone: ${esc(order.phone || '')}
        </p>

        <div style="text-align:center;margin-bottom:22px;">
          <a href="${esc(accountUrl)}" style="display:inline-block;background:#e8b838;color:#09090b;font-size:14px;font-weight:bold;text-decoration:none;padding:13px 26px;border-radius:8px;">View Your Orders</a>
        </div>

        <p style="margin:0;font-size:12px;color:#777;line-height:1.6;">
          This email is your order confirmation and proof of purchase. Keep the order number <strong>${esc(order.order_number)}</strong> for tracking.
          ${supportEmail ? `<br>Questions? Email us at <a href="mailto:${esc(supportEmail)}" style="color:#b88a1e;">${esc(supportEmail)}</a>${supportPhone ? ` or call ${esc(supportPhone)}` : ''}.` : ''}
        </p>
      </div>
      <div style="background:#fafafa;border-top:1px solid #ececef;padding:14px 26px;font-size:11px;color:#999;text-align:center;">
        &copy; ${new Date().getFullYear()} ${esc(brand)}. All rights reserved.
      </div>
    </div>
  </div>
</body>
</html>`;

  const textLines = [
    `${brand} - Order Confirmation`,
    'Proof of purchase',
    '',
    `Order number: ${order.order_number}`,
    `Order date: ${date}`,
    `Payment method: ${payment}`,
    `Status: ${order.status || 'pending'}`,
    '',
    'ITEMS',
    ...items.map((i) => `${Number(i.qty) || 1} x ${i.product_name} (Size ${i.size}, ${i.color}) - ${money(i.line_total)}`),
    '',
    ...totalsRows.map(([label, value]) => `${label}: ${value}`),
    '',
    'DELIVERY ADDRESS',
    order.customer_name || '',
    order.address || '',
    addressLine2,
    addressLine3,
    `Phone: ${order.phone || ''}`,
    '',
    `View your orders: ${accountUrl}`,
    supportEmail ? `Questions? Email ${supportEmail}${supportPhone ? ` or call ${supportPhone}` : ''}.` : '',
    '',
    `This email is your order confirmation and proof of purchase. Keep the order number ${order.order_number} for tracking.`
  ];

  return { subject, html, text: textLines.filter((l) => l !== '').join('\n') };
}

// Sends the confirmation email. Returns true when the email service accepts it.
export async function sendOrderConfirmationEmail(order, settings = {}) {
  const apiKey = String(process.env.RESEND_API_KEY || '').trim();
  if (!order || !order.email) return false;
  if (!apiKey) {
    console.log(`[Email] Order ${order.order_number}: confirmation email skipped (RESEND_API_KEY is not set).`);
    return false;
  }

  const from = String(process.env.EMAIL_FROM || '').trim() || 'Q7 Brothers <onboarding@resend.dev>';
  const { subject, html, text } = buildOrderEmail(order, settings);
  const payload = { from, to: [order.email], subject, html, text };
  const supportEmail = String(settings.contact_email || '').trim();
  if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(supportEmail)) payload.reply_to = supportEmail;

  try {
    const res = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(8000)
    });
    if (!res.ok) {
      const detail = await res.text().catch(() => '');
      console.error(`[Email] Order ${order.order_number}: Resend rejected the email (${res.status}): ${detail.slice(0, 300)}`);
      return false;
    }
    return true;
  } catch (err) {
    console.error(`[Email] Order ${order.order_number}: could not send the email: ${err.message}`);
    return false;
  }
}
