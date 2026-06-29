# RobleBot v3.8

Corrección de formato de mensajes:
- Los mensajes largos se dividen automáticamente en varios mensajes más cortos.
- La bienvenida inicial ahora sale en varios mensajes separados.
- La promo se divide en precio/financiación y luego condiciones.
- Los planos se dividen en: referencia, uso del link y pregunta final.
- Si alguna respuesta supera aproximadamente 480 caracteres, el sistema la parte automáticamente.
- En WhatsApp real se envían como mensajes separados con una pausa breve.
- En el simulador se ven como “Respuesta 1”, “Respuesta 2”, etc. solo cuando hay más de una.

Probar:
npm install
npm run dev

Abrir:
http://localhost:3000/simular
