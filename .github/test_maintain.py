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

    def test_update_merges(self):
        merge={"author":{"login":"catalog[bot]"},"parents":[{"sha":"tip"},{"sha":"main"}],"sha":"merge",
               "commit":{"verification":{"verified":True},"message":"Merge main"}}
        with patch.dict(m.os.environ,{"APP_LOGIN":"catalog[bot]"}):
            for status, expected in (("identical",True),("ahead",True),("diverged",False)):
                with patch.object(m,"api",return_value={"status":status}):
                    self.assertEqual(m.eligible([commit(),merge]),expected)
            merge["author"]["login"]="other[bot]"
            self.assertFalse(m.eligible([commit(),merge]))

    def test_refused_write_does_not_stop_the_others(self):
        repo="demo/app"
        entries=[{"number":n,"draft":False,"head":{"repo":{"full_name":repo},"sha":str(n)}} for n in (1,2)]
        with patch.dict(m.os.environ,{"GITHUB_REPOSITORY":repo}),patch.object(m,"api",return_value=entries), \
             patch.object(m,"maintain_one",side_effect=[m.subprocess.CalledProcessError(1,"gh"),False]) as one,patch("builtins.print"):
            m.maintain("verify")
        self.assertEqual(one.call_count,2)

    def test_branch_and_check(self):
        repo="demo/app"
        p={"number":3,"draft":False,"state":"open","user":{"login":"dependabot[bot]"},
           "head":{"repo":{"full_name":repo},"sha":"tip","ref":"dependabot/demo"},
           "mergeable":True,"mergeable_state":"clean","commits":1}
        for behind, kind, status, expected in ((1,"minor","success","merges"),(0,"minor","success","merge"),
                                                (0,"patch","failure",None),(0,"major","success",None)):
            calls=[]
            def api(path,*args):
                if args:
                    calls.append(path.split("/")[-1])
                    if path.endswith("/merge"): self.assertIn("sha=tip",args)
                    if path=="merges": self.assertIn("base=dependabot/demo",args)
                    return {"merged":True}
                if path.startswith("pulls?"):return [p]
                if path.startswith("pulls/3/commits"):return [commit(kind)]
                if path=="pulls/3":return p
                if path=="compare/main...tip":return {"behind_by":behind}
                if path.startswith("commits/tip/check-runs"):return {"check_runs":[{"app":{"slug":"github-actions"},"head_sha":"tip","conclusion":status}]}
                self.fail(path)
            with patch.dict(m.os.environ,{"GITHUB_REPOSITORY":repo}),patch.object(m,"api",api):
                m.maintain("verify")
            self.assertEqual(calls, [expected] if expected else [])


if __name__ == "__main__":
    unittest.main()
