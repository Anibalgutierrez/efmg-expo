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
