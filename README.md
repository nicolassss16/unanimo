# Unánimo Online

Juego web multijugador en tiempo real inspirado en **Unánimo**, construido con **Node.js + Express + Socket.IO** y frontend liviano en **HTML/CSS/JS puro**.

## Requisitos

- Node.js 18 o superior

## Cómo correrlo en local

```bash
npm install
npm start
```

Abrí `http://localhost:3000` en el navegador. Para probarlo entre varios dispositivos en tu misma red Wi-Fi, entrá usando la IP local de tu PC (por ejemplo `http://192.168.0.15:3000`) o exponelo con un túnel como `ngrok http 3000`.

## Cómo subirlo gratis a Render

1. Subí esta carpeta a un repositorio de GitHub.
2. En Render creá un **Web Service** apuntando al repo.
3. Configurá:
   - **Build Command:** `npm install`
   - **Start Command:** `npm start`
4. Render inyecta la variable `PORT` automáticamente y el servidor la toma por defecto.

## Personalizar palabras

Editá `words.json` para agregar o modificar las palabras disparadoras en las categorías `clasico`, `argentina` y `cultura`.
