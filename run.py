import socket
import webbrowser
import uvicorn


def _find_port(preferred: int = 8000) -> int:
    for port in range(preferred, preferred + 20):
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
            if s.connect_ex(("127.0.0.1", port)) != 0:
                return port
    return preferred


if __name__ == "__main__":
    port = _find_port(8000)
    url = f"http://127.0.0.1:{port}"
    print(f"\n  S&P 500 Date Analyzer running at {url}\n")
    uvicorn.run("app.main:app", host="127.0.0.1", port=port, reload=False)
