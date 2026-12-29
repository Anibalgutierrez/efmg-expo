import { ScrollViewStyleReset } from 'expo-router/html';
import { PropsWithChildren } from 'react';

export default function Root({ children }: PropsWithChildren) {
  return (
    <html lang="es">
      <head>
        <meta charSet="utf-8" />

        <meta
          name="viewport"
          content="width=device-width, initial-scale=1"
        />

        <meta name="referrer" content="no-referrer" />

        <script
          dangerouslySetInnerHTML={{
            __html: `(function(){if(location.pathname!=="/guardian-invitation"||!location.hash)return;var p=new URLSearchParams(location.hash.slice(1));var e=Array.from(p.entries());var t=e.length===1&&e[0][0]==="token"?e[0][1]:null;var q=new URLSearchParams(location.search).getAll("operationId");var o=q.length===1?q[0]:null;var validOperation=o&&(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(o)||/^[A-Za-z0-9_-]{20}$/.test(o));if(validOperation&&t&&/^[A-Za-z0-9_-]{43}$/.test(t)){var c=window.crypto&&window.crypto.randomUUID?window.crypto.randomUUID():Date.now().toString(36)+"-"+Math.random().toString(36).slice(2);window.__EFMG_GUARDIAN_INVITATION_CAPTURE__={operationId:o,token:t,captureId:c}}history.replaceState(history.state,"",location.pathname+location.search)})()`,
          }}
        />

        <meta
          name="theme-color"
          content="#0B0F1A"
        />

        <meta
          property="og:title"
          content="EFMG Villa Bosch"
        />

        <meta
          property="og:description"
          content="⚽ Todo lo nuevo de EFMG, ahora en nuestra app"
        />

        <meta
          property="og:image"
          content="https://efmartinguemes.web.app/icon-512.png"
        />

        <meta
          property="og:type"
          content="website"
        />

        <link
          rel="manifest"
          href="/manifest.webmanifest"
        />

        <ScrollViewStyleReset />
      </head>

      <body>
        {children}
      </body>
    </html>
  );
}
