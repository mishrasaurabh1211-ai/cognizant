import argparse
from uuid import UUID, uuid4

from .auth import issue_development_token
from .config import Settings


def main():
    parser = argparse.ArgumentParser(description="Issue an operator-controlled local demo token.")
    parser.add_argument("--user-id", type=UUID, default=None)
    parser.add_argument("--role", choices=["user", "reviewer"], default="user")
    parser.add_argument("--minutes", type=int, default=60)
    args = parser.parse_args()
    user_id = args.user_id or uuid4()
    print(f"User ID: {user_id}")
    print("Bearer token (keep private):")
    print(issue_development_token(Settings.from_env(), user_id, args.role, args.minutes))


if __name__ == "__main__":
    main()
