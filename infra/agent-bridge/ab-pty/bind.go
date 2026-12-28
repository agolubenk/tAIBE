package main

import (
	"fmt"
	"net"
	"strings"
)

// WireGuard-only listening policy.
//
// ab-pty proxies shells and files; the README of the bridge (OPS-82) puts it
// behind WireGuard only. AB_PTY_HOST is either a loopback address, a
// WireGuard-ish interface name (wg0 on Linux, utunN on macOS) or an address
// assigned to such an interface. A wildcard or any other address is refused
// at startup instead of silently exposing the daemon to the LAN.

func wireguardLike(name string) bool {
	return strings.HasPrefix(name, "wg") || strings.HasPrefix(name, "utun")
}

func resolveBindAddr(host, port string) (string, error) {
	host = strings.TrimSpace(host)
	if host == "" {
		host = "127.0.0.1"
	}
	if host == "*" || host == "0.0.0.0" || host == "::" {
		return "", fmt.Errorf("refusing to bind %q: only loopback or a WireGuard interface is allowed", host)
	}
	if ip := net.ParseIP(host); ip != nil {
		if ip.IsLoopback() {
			return net.JoinHostPort(ip.String(), port), nil
		}
		iface, err := interfaceForIP(ip)
		if err != nil || !wireguardLike(iface) {
			return "", fmt.Errorf("refusing to bind %s: only loopback or a WireGuard interface is allowed", host)
		}
		return net.JoinHostPort(ip.String(), port), nil
	}
	ifc, err := net.InterfaceByName(host)
	if err != nil {
		return "", fmt.Errorf("bind interface %q: %w", host, err)
	}
	if !wireguardLike(ifc.Name) {
		return "", fmt.Errorf("refusing to bind interface %q: only loopback or a WireGuard interface is allowed", ifc.Name)
	}
	ip, err := firstIPv4(ifc)
	if err != nil {
		return "", fmt.Errorf("bind interface %q: %w", ifc.Name, err)
	}
	return net.JoinHostPort(ip.String(), port), nil
}

func interfaceForIP(ip net.IP) (string, error) {
	ifaces, err := net.Interfaces()
	if err != nil {
		return "", err
	}
	for _, ifc := range ifaces {
		addrs, err := ifc.Addrs()
		if err != nil {
			continue
		}
		for _, a := range addrs {
			if ipnet, ok := a.(*net.IPNet); ok && ipnet.IP.Equal(ip) {
				return ifc.Name, nil
			}
		}
	}
	return "", fmt.Errorf("address %s is not assigned to any local interface", ip)
}

func firstIPv4(ifc *net.Interface) (net.IP, error) {
	addrs, err := ifc.Addrs()
	if err != nil {
		return nil, err
	}
	for _, a := range addrs {
		if ipnet, ok := a.(*net.IPNet); ok {
			if v4 := ipnet.IP.To4(); v4 != nil {
				return v4, nil
			}
		}
	}
	return nil, fmt.Errorf("no IPv4 address on %s", ifc.Name)
}
