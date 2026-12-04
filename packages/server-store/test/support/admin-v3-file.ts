/**
 * An `admin.sqlite` of version 3, exactly as the server of part 2 of the admin sign-in wrote it
 * (commit 2cb9b689): an admin, two sessions, three recovery codes of which one is used and the set
 * saved, the authenticator app on with a code used and one refused, a setting, a device's name, a
 * replaced device and a dismissed alert. Gzipped, as base64.
 * `specs/002-admin-sign-in/spec.md`, section 13, says how it was made.
 */
import { gunzipSync } from "node:zlib";

const PACKED = [
  "H4sIAAAAAAACCu3dzW/TZhwH8Md+mrp560NBmzV1HY9UUBtBRgNDPaBJfVm2VXVb6FJpsENk7CfEWhoH2+lWiUsqIe2Mdtlt",
  "f8GkXYDTTuO0w7bTdkAIwYXzhEDAJk224xJ3oWZoTFB9PznEj58nz8vPsdXnqet+ckazPMFrtrOue/wE2UdkmcxwTgiRCSGM",
  "PDVECBnoSUuEEEp2J5N3v/k+z06Q4aEHhJ3KrzJ5+Nc8yYncz9m/skvZHzMz2X3pxtADAgAAAPBSecOKOj0tdRRPP98Qetur",
  "i6ZnGbpnO1VH1NquMPvuZPOr5dlKmVdm57Qy71uET7qeaPGF5Ur5o/IqP726sDS7epYvls8WOmfyijoxIW3p/2w2lhh+djN8",
  "MsN9ltmvCT7/cXl+kU9aJn+flwpHw7KuMBzh8TltZY4vr1T48pqmdbMMR+ieMKu6t13djhIN3fWqsSFFBfz8Qmcpq6iFgrS1",
  "FozJEYa9IZzNqmGbwo2ncrFRxfMShjW7VllZWJ5fLS+VlyvdjtV1tx4fE19bXjizVn7uofmHqyc7GM+p3KC6UpCI1TTFl+7F",
  "huWJqt727CBdjXe6Woqn8+20oh4+LHWKQSxMsWEZotrU14Xbu52JxaE3h0+GKV4pf1qJBWC759wvGOZH+wrTmUF18fCz+tzb",
  "QLXUm8rWhhT14EGpMxr213LXLdcV5vZGOt7TaDef1BvC8fodqaO8T7gL9UFFHRuTOuNBO67wPKt5wY3elVgr0V4++XSk/SOx",
  "oTfaO0NxTBlU58eeFYqo7mop2ho6nRpUjxyRzoY9Cz/giott0TR2Jgfj/YxnBr096oqLha1LcjDay4vd0bquZTfd6J3uGG24",
  "9yV8/1uO2LDsthuW6ZtVbTc9qxG1GJ03rlOLR7WbIVq2Ue+bk3yquUI0d8l2bC+hgpZjb/QvwD8ofzi7plX4VHACHxvY/RsQ",
  "xrt6PNpKHaPP9YFStDXQnQqTzpykqKOj0tZn4eXcMOx20+u+yfFLeLjzRS7eLd11v7Ad8wUDb9T15oX+JYJw5f2JPLtN2G38",
  "VAAAAAAAAADwunpHSpFpWXYNZ7PlHfpctLzi+c1iS3e84nF6j97z5/8yu0TYD+wSogUAAAAAAADw35uRs0Qj5K1R+Tn4t2UU",
  "jwf3YBRLyi/ha0bqqUFKENRQ6tbgz/39VyaY/18j7Ca7hiMCAAAAAAAA8Eo5RDUpcclgnGrppEWBcP7/kLA/2UOEFQAAAAAA",
  "AGBPGaBEkikl6fD+/1uE/cFuISwAAAAAAAAAr6P9Mi1I8YeU0pxEx6ToYYayP/+n7Cphd9lP7CoiBgAAAAAAAPDqOEBpYcQR",
  "rYZuCLN4fpObU2bpTZmOj5miprcbXtEVXs2+UGzo661RiZ58I1oEKAaLAEVX3xDmiZNTU5lg/n+DsN/ZPXYDkQUAAAAAAAB4",
  "Ze0PfsvfuxpAGR2XetYCZJWeTPdbAwj//98jwh4hjAAAAAAAAAB7TkqhRB75Opz/3yfsPkICAAAAAAAAsJdkJDqimqXTdbsp",
  "MsH8/zFhjxEXAAAAAAAAgL0nRUfSZinPfiOUnSPsHPuOXUZUAAAAAAAAAP6dgpQimixnk1xn305QvyjJJ8hen5CDgrkE2et+",
  "+5pMkhsPn/93hbCb7Bq7gqMGAAAAAAAA8P84RDUpaSWA+oWSVgHkcaqlkxYAwr//v0PYHUQeAAAAAAAA4PX1tpQi78mS0seB",
  "r2rh/P8JYU8QKQAAAAAAAIA9SO7kZPI3wvn0cADwAAA=",
].join("");

export const adminVersionThreeFile = (): Buffer => gunzipSync(Buffer.from(PACKED, "base64"));
