# Praxis Mobile

A React Native and Expo companion for Praxis. Native tabs provide today's plan,
offline progress updates, contests, and profile settings. Learning content and
practice tools open in an embedded view of the web dashboard.

## Run

Start the [backend](../../README.md#get-started), then run from this directory:

```bash
cp .env.example .env
# Set EXPO_PUBLIC_API_BASE to your backend's address.
npm install
npx expo start
```

Open the app in Expo Go or an emulator. The backend must serve both the API
and web dashboard from the same origin.

| Device | `EXPO_PUBLIC_API_BASE` |
| --- | --- |
| Phone on the same Wi-Fi | `http://<your-computer-lan-ip>:4000` |
| Android emulator | `http://10.0.2.2:4000` |
| iOS simulator or browser | `http://localhost:4000` |

For a physical phone, set the backend's `HOST=0.0.0.0`. Restart Expo after
changing `.env`. Push registration also requires an EAS project ID, configured
in `app.json` or `EXPO_PUBLIC_EAS_PROJECT_ID`.

See the [user guide](USER_GUIDE.md) for tabs, offline behavior, and notifications.
