import gzip
import json
import os
import shutil
import subprocess
import sys
import tempfile
import time

import requests

UPLOAD_ID = os.environ["UPLOAD_ID"]
UPLOADER_URL = os.environ["UPLOADER_URL"].rstrip("/")
UPSTREAM_REPOSITORY = os.environ["UPSTREAM_REPOSITORY"]
BOT_LOGIN = os.environ["BOT_LOGIN"]
BOT_TOKEN = os.environ["BOT_TOKEN"]
ACTION_SECRET = os.environ["ACTION_SECRET"]

FORK_REPOSITORY = BOT_LOGIN + "/" + UPSTREAM_REPOSITORY.split("/")[1]
BRANCH_PREFIX = "upload/"
MAX_FILE_SIZE = 95 * 1024 * 1024
REVIEW_TIMEOUT = 15 * 60
REVIEW_POLL_INTERVAL = 20
STORAGE_DELAY = 120
STORAGE_RETRY_INTERVAL = 10
REJECTION_PREFIX = "Hey there, your pull request could not be merged automatically."

github = requests.Session()
github.headers.update({
  "Accept": "application/vnd.github+json",
  "Authorization": "Bearer " + BOT_TOKEN,
  "X-GitHub-Api-Version": "2022-11-28",
})

uploader = requests.Session()
uploader.headers.update({"Authorization": "Bearer " + ACTION_SECRET})


class UploadError(Exception):
  pass


def github_request(method, path, **arguments):
  response = github.request(method, "https://api.github.com" + path, timeout=60, **arguments)

  if response.status_code >= 400:
    raise RuntimeError(method + " " + path + " failed with HTTP " + str(response.status_code) + ": " + response.text)

  return response.json() if response.content else None


def report_status(status, message, pull_request=None):
  print(status + ": " + message)

  body = {"status": status, "message": message}

  if pull_request:
    body["pullRequest"] = pull_request

  response = uploader.post(UPLOADER_URL + "/internal/uploads/" + UPLOAD_ID + "/status", json=body, timeout=60)
  response.raise_for_status()


def get_stored(path, **arguments):
  deadline = time.time() + STORAGE_DELAY

  while True:
    response = uploader.get(UPLOADER_URL + "/internal/uploads/" + UPLOAD_ID + path, timeout=300, **arguments)

    if response.status_code != 404 or time.time() >= deadline:
      response.raise_for_status()
      return response

    response.close()
    time.sleep(STORAGE_RETRY_INTERVAL)


def read_manifest():
  deadline = time.time() + STORAGE_DELAY
  manifest = get_stored("").json()

  while manifest["status"] == "waiting-for-files" and time.time() < deadline:
    time.sleep(STORAGE_RETRY_INTERVAL)
    manifest = get_stored("").json()

  return manifest


def download_file(file_name, destination):
  with get_stored("/files/" + file_name, stream=True) as response:
    with gzip.GzipFile(fileobj=response.raw) as compressed, open(destination, "wb") as output:
      written = 0

      while chunk := compressed.read(1024 * 1024):
        written += len(chunk)

        if written > MAX_FILE_SIZE:
          raise UploadError(file_name + " is larger than " + str(MAX_FILE_SIZE // 1024 // 1024) + " MB uncompressed.")

        output.write(chunk)


def check_dump_file(file_name, path):
  try:
    with open(path, "rb") as dump_file:
      dump = json.load(dump_file)
  except (UnicodeDecodeError, json.JSONDecodeError) as error:
    raise UploadError(file_name + " isn't valid JSON: " + str(error))

  if not isinstance(dump, dict) or not isinstance(dump.get("version"), int) or "data" not in dump:
    raise UploadError(file_name + " isn't a Dumpspace file (it needs a version and data).")


def download_files(manifest, folder):
  for file_name in manifest["files"]:
    path = os.path.join(folder, file_name)

    try:
      download_file(file_name, path)
    except (OSError, EOFError, gzip.BadGzipFile) as error:
      raise UploadError(file_name + " isn't valid gzip data: " + str(error))

    if file_name.endswith(".json"):
      check_dump_file(file_name, path)


def delete_stored_files():
  response = uploader.delete(UPLOADER_URL + "/internal/uploads/" + UPLOAD_ID + "/files", timeout=60)
  response.raise_for_status()


def check_uploader_name(name):
  starboard = github_request("GET", "/repos/" + UPSTREAM_REPOSITORY + "/contents/Games/Starboard.json", headers={"Accept": "application/vnd.github.raw+json"})

  for entry in starboard:
    if entry["name"].lower() != name.lower():
      continue

    if entry.get("url") and not entry["url"].endswith("/" + BOT_LOGIN):
      raise UploadError("The name " + name + " belongs to a GitHub uploader on Dumpspace. Pick another name.")


def delete_finished_branches():
  branches = github_request("GET", "/repos/" + FORK_REPOSITORY + "/branches", params={"per_page": 100})

  for branch in branches:
    if not branch["name"].startswith(BRANCH_PREFIX):
      continue

    pull_requests = github_request(
      "GET", "/repos/" + UPSTREAM_REPOSITORY + "/pulls",
      params={"head": BOT_LOGIN + ":" + branch["name"], "state": "all"},
    )

    if pull_requests and all(pull_request["state"] == "closed" for pull_request in pull_requests):
      github_request("DELETE", "/repos/" + FORK_REPOSITORY + "/git/refs/heads/" + branch["name"])
      print("Deleted finished branch " + branch["name"])


GIT_ENVIRONMENT = {
  **os.environ,
  "GIT_CONFIG_COUNT": "1",
  "GIT_CONFIG_KEY_0": "credential.helper",
  "GIT_CONFIG_VALUE_0": "!f() { echo username=\"$BOT_LOGIN\"; echo password=\"$BOT_TOKEN\"; }; f",
}


def git(*arguments, cwd):
  subprocess.run(["git", *arguments], cwd=cwd, env=GIT_ENVIRONMENT, check=True)


def push_branch(manifest, files_folder, branch):
  platform_folder = "Games/" + manifest["engine"] + "/" + manifest["game"] + "/" + manifest["platform"]
  fork_url = "https://github.com/" + FORK_REPOSITORY + ".git"
  clone_folder = tempfile.mkdtemp()

  git("clone", "--depth", "1", "--filter=blob:none", "--sparse", fork_url, clone_folder, cwd=files_folder)
  git("sparse-checkout", "set", platform_folder, cwd=clone_folder)
  git("switch", "-c", branch, cwd=clone_folder)

  os.makedirs(os.path.join(clone_folder, platform_folder), exist_ok=True)

  for file_name in manifest["files"]:
    shutil.copyfile(os.path.join(files_folder, file_name), os.path.join(clone_folder, platform_folder, file_name))

  git("add", platform_folder, cwd=clone_folder)

  changes = subprocess.run(["git", "diff", "--cached", "--quiet"], cwd=clone_folder)
  if changes.returncode == 0:
    raise UploadError("These files are already on Dumpspace, there is nothing to update.")

  git("-c", "user.name=" + BOT_LOGIN, "-c", "user.email=" + BOT_LOGIN + "@users.noreply.github.com",
      "commit", "--quiet", "-m", "Upload " + manifest["game"] + " (" + manifest["platform"] + ") from UEDumper", cwd=clone_folder)
  git("push", "--quiet", "origin", branch, cwd=clone_folder)


def open_pull_request(manifest, branch):
  body = "\n".join([
    "Uploaded from UEDumper.",
    "",
    "Uploader: " + manifest["uploader"],
    "Upload: " + manifest["id"],
  ])

  return github_request("POST", "/repos/" + UPSTREAM_REPOSITORY + "/pulls", json={
    "title": "Upload " + manifest["game"] + " (" + manifest["platform"] + ")",
    "head": BOT_LOGIN + ":" + branch,
    "base": "main",
    "body": body,
    "maintainer_can_modify": False,
  })


def wait_for_review(pull_request):
  deadline = time.time() + REVIEW_TIMEOUT

  while time.time() < deadline:
    time.sleep(REVIEW_POLL_INTERVAL)

    current = github_request("GET", "/repos/" + UPSTREAM_REPOSITORY + "/pulls/" + str(pull_request["number"]))
    if current["merged"]:
      return "merged", "Merged! It's on Dumpspace now."

    comments = github_request("GET", "/repos/" + UPSTREAM_REPOSITORY + "/issues/" + str(pull_request["number"]) + "/comments")

    for comment in comments:
      if comment["body"].startswith(REJECTION_PREFIX):
        return "rejected", comment["body"]

    if current["state"] == "closed":
      return "rejected", "The pull request was closed without being merged."

  return "opened", "The pull request is open and waiting for a manual review."


def main():
  manifest = read_manifest()

  if manifest["status"] != "queued":
    print("Upload " + UPLOAD_ID + " is " + manifest["status"] + ", nothing to do.")
    return

  try:
    check_uploader_name(manifest["uploader"])

    report_status("processing", "Checking the files and opening the pull request.")

    files_folder = tempfile.mkdtemp()
    download_files(manifest, files_folder)

    github_request("POST", "/repos/" + FORK_REPOSITORY + "/merge-upstream", json={"branch": "main"})
    delete_finished_branches()

    branch = BRANCH_PREFIX + UPLOAD_ID
    push_branch(manifest, files_folder, branch)

    pull_request = open_pull_request(manifest, branch)
  except UploadError as error:
    report_status("failed", str(error))
    return
  except Exception:
    report_status("failed", "Something went wrong while opening the pull request. Try again later.")
    raise
  finally:
    delete_stored_files()

  pull_request_link = {"number": pull_request["number"], "url": pull_request["html_url"]}

  report_status("opened", "Pull request opened, waiting for the Dumpspace checks.", pull_request_link)

  status, message = wait_for_review(pull_request)
  report_status(status, message, pull_request_link)


if __name__ == "__main__":
  sys.exit(main())
