//! Whose request it is: the address of the visitor, not of a proxy.
//!
//! A header only counts when the hop that wrote it is known. In production
//! a request comes through Cloudflare and then Caddy on this machine:
//!
//! | Connection from | Headers that count | The client is |
//! |---|---|---|
//! | another machine | none | the connection's address |
//! | loopback (Caddy) | the last `X-Forwarded-For` entry, which Caddy itself appends | that address |
//! | loopback, and that address is Cloudflare's | also `CF-Connecting-IP`, which Cloudflare overwrites | the visitor Cloudflare names |
//!
//! So someone who goes around Cloudflare, straight to the machine, is known
//! by their own address, whatever headers they send.

use std::net::{IpAddr, SocketAddr};

use axum::extract::ConnectInfo;
use axum::http::HeaderMap;

const CF_CONNECTING_IP: &str = "cf-connecting-ip";
const X_FORWARDED_FOR: &str = "x-forwarded-for";

/// Cloudflare's IPv4 ranges, <https://www.cloudflare.com/ips-v4>, read on
/// 2027-01-01. Visitors through a range missing here share the limits of
/// their Cloudflare machine, so update the list when Cloudflare does.
const CLOUDFLARE_V4: [([u8; 4], u32); 15] = [
    ([173, 245, 48, 0], 20),
    ([103, 21, 244, 0], 22),
    ([103, 22, 200, 0], 22),
    ([103, 31, 4, 0], 22),
    ([141, 101, 64, 0], 18),
    ([108, 162, 192, 0], 18),
    ([190, 93, 240, 0], 20),
    ([188, 114, 96, 0], 20),
    ([197, 234, 240, 0], 22),
    ([198, 41, 128, 0], 17),
    ([162, 158, 0, 0], 15),
    ([104, 16, 0, 0], 13),
    ([104, 24, 0, 0], 14),
    ([172, 64, 0, 0], 13),
    ([131, 0, 72, 0], 22),
];

/// Cloudflare's IPv6 ranges, <https://www.cloudflare.com/ips-v6>, read on
/// 2027-01-01: the first 32 bits and the prefix length, none above 32.
const CLOUDFLARE_V6: [(u32, u32); 7] = [
    (0x2400_cb00, 32),
    (0x2606_4700, 32),
    (0x2803_f800, 32),
    (0x2405_b500, 32),
    (0x2405_8100, 32),
    (0x2a06_98c0, 29),
    (0x2c0f_f248, 32),
];

/// The address of the client that sent a request with these `headers` over a
/// connection from `peer`. `None` only without a `peer`, as in a test that
/// calls the router in memory.
pub(crate) fn client_ip(
    headers: &HeaderMap,
    peer: Option<&ConnectInfo<SocketAddr>>,
) -> Option<IpAddr> {
    let peer = peer?.0.ip().to_canonical();
    if !peer.is_loopback() {
        return Some(peer);
    }
    let Some(hop) = last_address(headers, X_FORWARDED_FOR) else {
        return Some(peer);
    };
    if !is_cloudflare(hop) {
        return Some(hop);
    }
    Some(last_address(headers, CF_CONNECTING_IP).unwrap_or(hop))
}

/// The last address in the comma-separated lists of every `name` header: the
/// one the nearest hop wrote.
fn last_address(headers: &HeaderMap, name: &str) -> Option<IpAddr> {
    let line = headers.get_all(name).iter().next_back()?.to_str().ok()?;
    let address: IpAddr = line.rsplit(',').next()?.trim().parse().ok()?;
    Some(address.to_canonical())
}

fn is_cloudflare(ip: IpAddr) -> bool {
    let (bits, in_v6) = match ip {
        IpAddr::V4(v4) => (v4.to_bits(), false),
        // No range is longer than 32 bits.
        IpAddr::V6(v6) => ((v6.to_bits() >> 96) as u32, true),
    };
    let within = |network: u32, prefix: u32| (bits ^ network) >> (32 - prefix) == 0;
    if in_v6 {
        CLOUDFLARE_V6.iter().any(|&(net, len)| within(net, len))
    } else {
        CLOUDFLARE_V4
            .iter()
            .any(|&(net, len)| within(u32::from_be_bytes(net), len))
    }
}

#[cfg(test)]
mod tests {
    use axum::http::{HeaderName, HeaderValue};

    use super::*;

    fn client(peer: &str, headers: &[(&'static str, &str)]) -> String {
        let peer = ConnectInfo(SocketAddr::new(peer.parse().unwrap(), 1));
        let headers = headers
            .iter()
            .map(|&(name, value)| {
                (
                    HeaderName::from_static(name),
                    HeaderValue::from_str(value).unwrap(),
                )
            })
            .collect();
        client_ip(&headers, Some(&peer)).unwrap().to_string()
    }

    #[test]
    fn a_direct_connection_is_known_by_its_own_address() {
        let forged = [
            (X_FORWARDED_FOR, "173.245.48.1"),
            (CF_CONNECTING_IP, "203.0.113.1"),
        ];
        assert_eq!(client("192.0.2.1", &forged), "192.0.2.1");
        // Even from Cloudflare: production has Caddy in between.
        assert_eq!(client("173.245.48.1", &forged), "173.245.48.1");
        assert_eq!(client("::ffff:192.0.2.1", &[]), "192.0.2.1");
    }

    #[test]
    fn through_caddy_the_last_forwarded_address_counts() {
        assert_eq!(
            client(
                "127.0.0.1",
                &[(X_FORWARDED_FOR, "203.0.113.9, 198.51.100.7")]
            ),
            "198.51.100.7"
        );
        // Two header lines are one list; the last line is the nearest hop's.
        let lines = [
            (X_FORWARDED_FOR, "203.0.113.9"),
            (X_FORWARDED_FOR, "198.51.100.7"),
        ];
        assert_eq!(client("::1", &lines), "198.51.100.7");
    }

    #[test]
    fn cf_connecting_ip_counts_only_when_cloudflare_connected() {
        let named = |hop| {
            client(
                "127.0.0.1",
                &[(X_FORWARDED_FOR, hop), (CF_CONNECTING_IP, "2001:db8::5")],
            )
        };
        for cloudflare in [
            "173.245.48.0",
            "173.245.63.255",
            "162.159.255.255",
            "172.71.0.1",
            "2400:cb00::1",
            "2a06:98c7:ffff::1",
        ] {
            assert_eq!(named(cloudflare), "2001:db8::5", "{cloudflare}");
        }
        for other in [
            "173.245.47.255",
            "173.245.64.0",
            "162.160.0.0",
            "172.72.0.0",
            "2400:cb01::1",
            "2a06:98c8::1",
        ] {
            assert_eq!(named(other), other);
        }
    }

    #[test]
    fn broken_or_missing_headers_fall_back_to_the_known_hop() {
        assert_eq!(client("127.0.0.1", &[]), "127.0.0.1");
        // Without `X-Forwarded-For` nothing says that Cloudflare connected.
        assert_eq!(
            client("127.0.0.1", &[(CF_CONNECTING_IP, "203.0.113.1")]),
            "127.0.0.1"
        );
        assert_eq!(
            client("127.0.0.1", &[(X_FORWARDED_FOR, "unknown")]),
            "127.0.0.1"
        );
        let bad_visitor = [
            (X_FORWARDED_FOR, "173.245.48.1"),
            (CF_CONNECTING_IP, "not-an-ip"),
        ];
        assert_eq!(client("127.0.0.1", &bad_visitor), "173.245.48.1");
        assert_eq!(client_ip(&HeaderMap::new(), None), None);
    }
}
