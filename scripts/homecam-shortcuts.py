#!/usr/bin/env python3
"""아이폰 외출·귀가 단축어 파일을 만든다 → data/shortcuts/{leave,home}.shortcut
웹후크 주소는 키체인 homecam-webhook-url 에서 읽어 파일 안에 넣는다. data/ 는 커밋되지 않는다.
받는 주소는 /voice/shortcut/leave.shortcut?k=<내려받기 열쇠> (workBoard.ts shortcutKey)"""
import os
import plistlib
import shutil
import subprocess
import tempfile
import uuid

OUT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "data", "shortcuts")
SHORTCUTS = {"leave": "외출 모드 켜", "home": "외출 모드 꺼"}


def text(value):
    return {"Value": {"string": value}, "WFSerializationType": "WFTextTokenString"}


def workflow(url, content):
    body = {"Value": {"WFDictionaryFieldValueItems": [{"WFItemType": 0, "WFKey": text("content"), "WFValue": text(content)}]}, "WFSerializationType": "WFDictionaryFieldValue"}
    request = {"UUID": str(uuid.uuid4()).upper(), "WFURL": url, "WFHTTPMethod": "POST", "WFHTTPBodyType": "JSON", "ShowHeaders": False, "WFJSONValues": body}
    return {
        "WFWorkflowClientVersion": "2605.0.5",
        "WFWorkflowMinimumClientVersion": 900,
        "WFWorkflowMinimumClientVersionString": "900",
        "WFWorkflowIcon": {"WFWorkflowIconStartColor": 463140863, "WFWorkflowIconGlyphNumber": 59511},
        "WFWorkflowImportQuestions": [],
        "WFWorkflowTypes": [],
        "WFWorkflowInputContentItemClasses": [],
        "WFWorkflowActions": [{"WFWorkflowActionIdentifier": "is.workflow.actions.downloadurl", "WFWorkflowActionParameters": request}],
    }


url = subprocess.check_output(["security", "find-generic-password", "-s", "homecam-webhook-url", "-w"], text=True).strip()
os.makedirs(OUT, mode=0o700, exist_ok=True)
with tempfile.TemporaryDirectory() as tmp:
    for name, content in SHORTCUTS.items():
        raw = os.path.join(tmp, f"{name}.shortcut")
        with open(raw, "wb") as f:
            plistlib.dump(workflow(url, content), f, fmt=plistlib.FMT_BINARY)
        # shortcuts 는 외장 디스크(/Volumes)에 바로 쓰지 못해 임시 폴더에 서명하고 옮긴다
        signed = os.path.join(tmp, f"{name}-signed.shortcut")
        # shortcuts 는 정상일 때도 경고를 stderr 로 쏟는다. 실패는 종료 코드로 본다
        subprocess.run(["shortcuts", "sign", "--mode", "anyone", "--input", raw, "--output", signed], check=True, stderr=subprocess.DEVNULL, timeout=60)
        shutil.move(signed, os.path.join(OUT, f"{name}.shortcut"))
print("만들었습니다:", os.path.realpath(OUT))
