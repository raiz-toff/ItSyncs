# Sign in to the admin page

The admin page has one account: the owner. This page says how you sign in, and how you get back in when something is lost.

On this page:

- [Password](#password)
- [Recovery codes](#recovery-codes)
- [Authenticator app](#authenticator-app)
- [Passkeys](#passkeys)
- [You forgot the password](#you-forgot-the-password)
- [You lost the phone with the authenticator app](#you-lost-the-phone-with-the-authenticator-app)
- [You lost everything](#you-lost-everything)
- [Sign out](#sign-out)

Devices never need the password. Whatever you change here, your devices keep syncing, and no note is touched.

## Password

You choose the password in the first setup. It has 12 characters or more. Whoever has it can read every note on the server, so use one that you use nowhere else. A sentence is a good password.

The page asks for the password only over HTTPS, or in a browser on the server's own computer.

To change it: **Settings**, **Sign-in**, **Change the password…**. Every other browser that is signed in must then sign in again.

After several wrong tries, the server makes the address that tried wait, up to 15 minutes.

## Recovery codes

Right after the password, the page shows 10 recovery codes. A recovery code stands in for one thing that is lost: the password, or the authenticator app. Each code works once.

- Keep them where you find them without this server: in a password manager, or on paper. They are shown only once.
- **Settings** says how many are left.
- **Make new recovery codes…** makes 10 new ones. The old ones stop working at once.

## Authenticator app

This is optional. With it, signing in needs your password and then a 6-digit code from an app on your phone. Somebody who learns the password alone does not get in.

To turn it on: **Settings**, **Sign-in**, **Set up an authenticator app…**. The page shows a QR code. Scan it with the app, and type the 6-digit code the app shows. Any authenticator app works, for example Aegis, Google Authenticator or Microsoft Authenticator, and most password managers.

- The codes depend on the time. The clocks of the server and of the phone must be right: [The authenticator code is refused](TROUBLESHOOTING.md#the-authenticator-code-is-refused).
- To move to another phone: **Use another app or phone…**. The old app works until the new one has shown its first code.
- To turn it off: **Turn it off…**. The page asks for the app's code or for a recovery code.

## Passkeys

This is optional. A passkey signs you in with your fingerprint, your face, a PIN or the screen lock of your device, without the password. On the sign-in page, press **Sign in with a passkey**. The password keeps working: a passkey is never the only way in.

To add one: **Settings**, **Sign-in**, **Add a passkey…**. Your browser asks where to keep it: on this device, in your password manager, or on a security key.

- A passkey belongs to the address of the server, the one in `ITSYNCS_PUBLIC_URL`. That address must start with `https` and be a name, not a number. If the address changes, the passkeys stop working: sign in with the password, remove them, and add new ones.
- Where a passkey cannot work, the page shows no button for it and says why: [The passkey does not work at this address](TROUBLESHOOTING.md#the-passkey-does-not-work-at-this-address).
- To remove one: **Settings**, the passkey, **Remove…**. Removing the last one is fine.
- If you forgot the password and still have a passkey: sign in with the passkey, then **Settings**, **Set a new password with a passkey…**.

Passkeys were tried with Chrome and a passkey made in software. They were not tried with real phones, security keys, Safari or Firefox.

## You forgot the password

1. On the sign-in page, choose **Forgot password?**.
2. Type one of your recovery codes and a new password.
3. If the authenticator app is on, the page asks for its 6-digit code too.

The recovery code is used up, and every browser is signed out.

## You lost the phone with the authenticator app

1. Sign in with your password.
2. When the page asks for the 6-digit code, choose **I can't use my authenticator app**.
3. Type one of your recovery codes. It is used up.
4. The page asks what to do with the app. Choose **Set it up again** for a new phone, or **Turn it off**.

If you choose **Keep it as it is**, each later sign-in uses up one more recovery code.

## You lost everything

The password and the recovery codes are both gone. The server itself can let you in, if you can run a command on its computer:

```sh
docker exec itsyncs reset-code
```

It prints a code that works once, for 15 minutes. Then:

1. On the sign-in page, choose **Forgot password?**, then **I have a code from the server**.
2. Type the code and a new password.
3. The page shows 10 new recovery codes. Save them.

What this changes: every browser is signed out, the old recovery codes stop working, an authenticator app that was on is turned off, and every passkey is removed. The page keeps an alert, "The admin password was reset", with the date.

What it does not change: your devices sync the whole time, and no note is touched.

Only somebody who can run commands on the server's computer can make this code. That is the same person who could read the server's data.

If the command answers that there is no admin yet, the first setup was never finished: use `docker exec itsyncs setup-code` and open the admin page. Other answers of the command: [Health and logs](SERVER-HEALTH.md#the-admins-data-is-gone-or-damaged).

## Sign out

**Settings**, **Sign-in**, **Sign out** ends this browser's session. **Sign out everywhere** ends every browser's. Devices sync on.

A session also ends by itself: after 12 hours without use, and after 7 days in any case.
