# RobleBot v3.9 Render Ready

Esta versión es igual a v3.8, pero preparada para subir a Render.

Cambio técnico:
- Ahora puede usar `DATA_DIR=/var/data` para guardar `leads.json` y `messages.json` en un disco persistente.
- Si no configurás `DATA_DIR`, funciona igual con la carpeta local `data`.

Comandos Render:
- Build Command: `npm install`
- Start Command: `npm start`

Variables de entorno:
- NODE_ENV=production
- VERIFY_TOKEN=roblebot_token_123
- PANEL_PASSWORD=roble123
- BUFFER_SECONDS=4
- WHATSAPP_TOKEN=token_de_meta
- PHONE_NUMBER_ID=id_del_numero_de_meta
- ADMIN_PHONE=549299XXXXXXXX
- DATA_DIR=/var/data

Webhook:
- Callback URL: `https://TU-SERVICIO.onrender.com/webhook`
- Verify token: `roblebot_token_123`
- Evento: `messages`

Panel:
- `https://TU-SERVICIO.onrender.com/panel`
- Clave: `roble123`
