/**
 * An `admin.sqlite` of version 2, exactly as the server of part 1 of the admin sign-in wrote it
 * (commit 5268a6e2): an admin, two sessions, three recovery codes of which one is used and the set
 * saved, a setting, a device's name, a replaced device and a dismissed alert. Gzipped, as base64.
 * `specs/002-admin-sign-in/spec.md`, section 12, says how it was made.
 */
import { gunzipSync } from "node:zlib";

const PACKED = [
  "H4sIAAAAAAACCu3dzWvbZhwH8Ed6Yjt+29N0bGaErA+koTGNl7gh9FAGeZm2hShO6tmwdAejWE9iM8dyJNlbIJcE+g+UXXbb",
  "XzDYpclpp/W0w7bTdiilsEvOo1BaOhiSrNQKbtSNbSTh+/HBel78PI9+j5XwPBHKJ7fVui34hmFuaTafJpeILJNZzgkhMiEk",
  "TV6KEkIGetJSt85pZPLe19+l2TRJJWYJu5UuMvmNX9IkJVI/Jf9MLid/SMwmLxEAAAAAODf2lpOxTDYr7Zdtbb0hTFE1OsLc",
  "qVQNXVjBVGqhqMyVFF6am1cVHizj4wnuqOt8sVBSPlKKfLW4uDxXXONLyhqfK5dWFgsLRWVZKZQmvKo1zarxeXVlnhdWSrxQ",
  "VlVeLizeLivd8qopNFvoFc0+btKv2K3RtgLFTmb2ViqaWclKpN7UxZfWdqNui4rWtg03XQkOupIPptPteCwzNibt5dxY6KJT",
  "r4pKU9sSVu9xIhCH3hI+7qV4Sfm0FAjA8ci5U9Er9/OyNxPRzNLYq8bc20El35tKbgzGMleuSHvD3njr1lbdsoR+fBAPjtTP",
  "5uNaQ5h2v5ma4H3Cna1FY5mREWlv1O3HErZdb25a/nss0Iufy8dfnmn/SHS0RvtkKCZj0czCyKtC4bddyftHg6uRaOb6dWnN",
  "G5n3AUtst0WzejIZDY4zWOiOdsIS29n9Xdk927tL3bO1rLrRtPx3euJsvdz/4PvfMkWnbrQtr07fokq7adcbfo/+dWOZG8Go",
  "dgtEy6jW+paEX2qWEM1Tik3DDmmgZRqd/hX4B8qHc2W1xKfcC3hy4PRvgBfvyg3/KDJJX+sDef/IWQIPuj/65qVYZnhY2v/M",
  "nWitWjXaTbv7JgemuZsZMssLHysLS3y8rvP3eT7rn7hmWV8Ypv4PA1+tac3N/jXccDkLfIk9JuwxfpcBAAAAAAAAnFfvShFy",
  "U5atqrnTsq9+Llp2bn0n19JMO5enR/TIWf/LbJew79kuogUAAAAAAADw75uVk0Ql5J1h+TU4t2Xkbrj3YOTysZ+916zU04IU",
  "wm0h323BWfs7r4S7/j8g7CE7wIwAAAAAAAAAnClXqSqFbhmMUjUetingrf+fEvaCPUVYAQAAAAAAAC6UAUokmVIS9+7/f0TY",
  "H+wRwgIAAAAAAABwHl2WaVYKPqSUpiQ6IvkPM5Sd9T9l9wn7nf3I7iNiAAAAAAAAAGfHm5Rmh0zRamhVoefWd7g+peffluno",
  "iC42tHbDzlnC3jA2cw1tqzUs0Zm3/E2AnLsJkLO0jtCnZ6amEu76/wFhv7Ej9gCRBQAAAAAAADizLrt/5e/dDaCMjko9ewFy",
  "hs7E++0BeP//7xlhzxBGAAAAAAAAgAsnEqNEHvrKW/8/IewJQgIAAAAAAABwkSQkOpTR86s1oykS7vr/OWHPERcAAAAAAACA",
  "iydCh+J6Ps1+JZTdIewO+5bdRVQAAAAAAAAA/p6sFCGqLCfDHLJvrlGnKkmHSB5ek92KqRDJQ6d/VSbhnXvP/7tH2EN2wO5h",
  "1gAAAAAAAAD+H1epKoXtBFCnUtgugDxK1XjYBsBf1qB4sADQAAA=",
].join("");

export const adminVersionTwoFile = (): Buffer => gunzipSync(Buffer.from(PACKED, "base64"));
