# WhatsApp template for alerts

Lets the bot send alerts and the daily summary when the ops number hasn't
messaged it for more than 24 hours. Submit it for the AirBridge WhatsApp
account, then set `WHATSAPP_OPS_TEMPLATE=airbridge_account_alert` and
`WHATSAPP_OPS_TEMPLATE_LANG=en`.

| Field | Value |
| --- | --- |
| Name | `airbridge_account_alert` |
| Category | Utility |
| Language | English (`en`) |
| Header (text) | AirBridge account alert |
| Footer | AirBridge service message |

Body:

```
There is an update on your AirBridge business account.

Details: {{1}}

Please check your account when you can. You receive this message because this number is registered for AirBridge account alerts.
```

Sample for `{{1}}` (Meta rejects samples containing `#`, `$` or `%`):

```
Refund due for order 6113af1b. Pay back 5.00 USD to EcoCash 0771234567.
```
