"""Offline policy checks. No GitHub writes."""
import unittest
from unittest.mock import patch
import maintain as m


def commit(kind="patch", author="dependabot[bot]", signed=True):
    return {"author":{"login":author},"parents":[{}],"sha":"tip","commit":{
        "verification":{"verified":signed},
        "message":"---\nupdated-dependencies:\n- dependency-name: demo\n  update-type: version-update:semver-"+kind+"\n..."}}


class Policy(unittest.TestCase):
    def test_allowed(self):
        for kind in ("minor", "patch"):
            self.assertTrue(m.eligible([commit(kind)]))

    def test_review(self):
        for items in ([], [commit("major")], [commit(),commit("major")],
                      [commit(signed=False)], [commit(author="other")], [commit("unknown")]):
            self.assertFalse(m.eligible(items))

    def test_branch_and_check(self):
        repo="demo/app"
        p={"number":3,"draft":False,"state":"open","user":{"login":"dependabot[bot]"},
           "head":{"repo":{"full_name":repo},"sha":"tip","ref":"dependabot/demo"},
           "mergeable":True,"mergeable_state":"clean","commits":1}
        for behind, kind, status, expected in ((1,"minor","success","update-branch"),(0,"minor","success","merge"),
                                                (0,"patch","failure",None),(0,"major","success",None)):
            calls=[]
            def api(path,*args):
                if args:
                    calls.append(path.split("/")[-1])
                    if path.endswith("/merge"): self.assertIn("sha=tip",args)
                    return {"merged":True}
                if path.startswith("pulls?"):return [p]
                if path.startswith("pulls/3/commits"):return [commit(kind)]
                if path=="pulls/3":return p
                if path=="compare/main...tip":return {"behind_by":behind}
                if path.startswith("commits/tip/check-runs"):return {"check_runs":[{"app":{"slug":"github-actions"},"head_sha":"tip","conclusion":status}]}
                self.fail(path)
            with patch.dict(m.os.environ,{"GITHUB_REPOSITORY":repo,"CHECKED_SHA":""}),patch.object(m,"api",api),patch.object(m,"gh"):
                m.maintain("ci.yml","verify")
            self.assertEqual(calls, [expected] if expected else [])


if __name__ == "__main__":
    unittest.main()
