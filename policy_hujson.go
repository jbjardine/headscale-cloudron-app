// policy_hujson standardizes HuJSON from stdin without changing its values.
package main

import (
    "fmt"
    "io"
    "os"

    "github.com/tailscale/hujson"
)

func main() {
    data, err := io.ReadAll(io.LimitReader(os.Stdin, 1024*1024+1))
    if err == nil && len(data) > 1024*1024 {
        err = fmt.Errorf("policy too large")
    }
    if err == nil {
        data, err = hujson.Standardize(data)
    }
    if err != nil {
        fmt.Fprintln(os.Stderr, "invalid HuJSON")
        os.Exit(1)
    }
    if _, err = os.Stdout.Write(data); err != nil {
        os.Exit(1)
    }
}
