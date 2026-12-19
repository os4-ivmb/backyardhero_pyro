This is a [Next.js](https://nextjs.org) project bootstrapped with [`create-next-app`](https://nextjs.org/docs/pages/api-reference/create-next-app).

See [3D previews](SIMULATION.md) for show settings, inventory effects and supported import formats.

## Getting Started

First, run the development server:

```bash
npm run dev
# or
yarn dev
# or
pnpm dev
# or
bun dev
```

Open [http://localhost:3000](http://localhost:3000) with your browser to see the result.

You can start editing the page by modifying `pages/index.js`. The page auto-updates as you edit the file.

[API routes](https://nextjs.org/docs/pages/building-your-application/routing/api-routes) can be accessed on [http://localhost:3000/api/hello](http://localhost:3000/api/hello). This endpoint can be edited in `pages/api/hello.js`.

The `pages/api` directory is mapped to `/api/*`. Files in this directory are treated as [API routes](https://nextjs.org/docs/pages/building-your-application/routing/api-routes) instead of React pages.

This project uses [`next/font`](https://nextjs.org/docs/pages/building-your-application/optimizing/fonts) to automatically optimize and load [Geist](https://vercel.com/font), a new font family for Vercel.

## Learn More

To learn more about Next.js, take a look at the following resources:

- [Next.js Documentation](https://nextjs.org/docs) - learn about Next.js features and API.
- [Learn Next.js](https://nextjs.org/learn-pages-router) - an interactive Next.js tutorial.

You can check out [the Next.js GitHub repository](https://github.com/vercel/next.js) - your feedback and contributions are welcome!

## Deploy on Vercel

The easiest way to deploy your Next.js app is to use the [Vercel Platform](https://vercel.com/new?utm_medium=default-template&filter=next.js&utm_source=create-next-app&utm_campaign=create-next-app-readme) from the creators of Next.js.

Check out our [Next.js deployment documentation](https://nextjs.org/docs/pages/building-your-application/deploying) for more details.

## Single Shot inventory

Under **Inventory → Single Shot**, choose **Add item** and select Single Shot, Single Shot Artillery, Comet or Mine. Quantity counts individual products. Keep numbered shell packs under **Artillery**. Each item can have a manufacturer, an optional fractional lift delay in seconds, a YouTube video with a whole-second start time, and its own 3D effect. Leave lift blank when it does not apply. Zero is saved explicitly.

Expand **3D simulation** to import an effect file or create a timeline, then save the item. The inventory video link opens at the saved start time. The show editor lists the four types individually.

## Pyro Library

Use **Inventory → Import from Pyro Library** to search by name, type or manufacturer and filter by 3D preview or YouTube availability. The on-device app downloads the public directory and keeps a validated copy in BYH_DATA_DIR for offline search. **Refresh** checks for a newer copy. Sign in under **Settings → Cloud** to import a full item or share one of your own. The cloud builder uses your existing browser login.

The optional manufacturer is stored in inventory metadata. **Share to Pyro Library** on an existing item asks for confirmation and publishes the current form as a snapshot. Normal saves and Cloud sync keep your inventory private. Imports copy saved visuals and start with zero stock. Editing a copy never updates the original.

For local development set BYH_PYRO_INDEX_URL to the public JSON location and BYH_PYRO_GATEWAY to the trusted gateway origin. The gateway must use the same Supabase project as Settings. These overrides are server-side only. The default endpoints are https://download.backyard-hero.com/download/pyro/index-v1.json and https://cloud.backyard-hero.com/api/pyro.
