"""Parking intent boundaries, with no case IDs, answer tables, or data access.

Direct rules recognize only short, complete requests. The broader evidence
analysis gates a model prediction; uncertainty is held rather than relabeled.
"""
import re


def normalize_request(query):
    # Preserve title, negation, completion, amounts and incident context for Laya.
    return re.sub(r"\s+", " ", query).strip()


def _has(pattern, text):
    return bool(re.search(pattern, text))


def _body(query):
    q = normalize_request(query).lower()
    if "문의:" in q:
        q = q.split("문의:", 1)[1].strip() or q
    # Remove only explicitly declined topics, never generic '안/없/아니'.
    q = re.sub(r"(?:환불|취소|교환|반품)(?:[은는을를])?\s*(?:말고|아니고|할\s*생각[은이]?\s*없고)", " ", q)
    return q


def _evidence(query):
    q = _body(query)
    receipt = _has(r"영수증|세금\s*계산서|현금\s*영수증|매출\s*전표", q)
    automatic = _has(r"자동\s*(?:결제|갱신|연장|이체)", q)
    settlement = _has(r"환[불볼].{0,12}(?:완료|처리.{0,3}(?:됐|되었|하셨|끝))", q) and _has(
        r"입금|입[금급].{0,8}안|돈.{0,8}(?:안|않|없)|카드.{0,8}(?:취소|내역)|반영|취소\s*내역", q)
    refund = _has(r"환[불볼]|중도\s*해지|(?:결제|구매|이용권|정기권|신청|연장).{0,12}취소|취소\s*(?:요청|부탁|해주세요)", q)
    if _has(r"환불[은을]?\s*(?:원하지\s*않|필요\s*없)|환불\s*하지\s*않", q):
        refund = False
    if settlement:
        refund = False
    approval = _has(r"승인|심사|신청\s*(?:내역|상태|진행)|접수\s*상태", q)
    approve_action = _has(r"승인\s*(?:해|하|요청|부탁|대기|확인)|승인.{0,10}(?:안|않|언제|대기|확인)", q)
    application = approval or _has(
        r"신규\s*신청|재등록|수동\s*(?:갱신|연장)|(?:정기권|이용권).{0,20}(?:연장|갱신|신청)|"
        r"(?:차량|차종|번호|동호수|세대|주차장).{0,15}(?:변경|추가|신청)|"
        r"(?:입주민|거주|재직|사업자|인증).{0,20}(?:서류|증빙|제출|승인)", q)
    failure = _has(
        r"오류|에러|먹통|고장|(?:버튼|화면|앱|어플|페이지|로그인|인증번호|차량\s*인식|인식|차단기|결제).{0,22}"
        r"(?:안\s*(?:되|돼|됩|됨|열|눌|와)|되지\s*않|불가|않[아는]|활성화.{0,5}않)|"
        r"(?:차량|차단기).{0,15}(?:미인식|인식\s*불가)|인식\s*안됨", q)
    # An unavailable product/approval is not a software failure by itself.
    technical = failure or _has(r"로그인|비밀번호|회원\s*가입|앱\s*설치|사용\s*방법|인증번호", q)
    product = _has(
        r"가격|요금제|할인\s*(?:조건|대상|가능)|얼마|몇\s*(?:원|시간|일)|"
        r"(?:이용|사용|정기권|일일권).{0,12}(?:시간|기간|종류|조건)|"
        r"(?:구매|판매|신청).{0,8}(?:가능|불가)|매진|장기\s*주차|재고|"
        r"(?:구매|결제).{0,12}(?:정기권|상품).{0,8}없|(?:어떤|어느|무슨).{0,8}(?:권|상품)", q)
    facility = _has(r"출입구|진입로|진출입|높이\s*제한|시설\s*(?:위치|운영)|주차장.{0,10}(?:주소|위치|운영\s*시간)|화장실|엘리베이터", q)
    billing = receipt or automatic or settlement or _has(r"결제|청구|납부|입금|카드|계좌|이체|증빙\s*발급", q)
    handoff = _has(r"(?:상담원|상담사|담당자).{0,12}(?:연결|통화|이관)|민원|분쟁|항의", q)
    multiple = (_has(r"별도로|각각|따로|동시에", q) and sum((receipt, refund, application, facility)) >= 2)
    supported = {category for category, active in (
        ("product", product), ("shipping_order", application), ("refund_exchange", refund),
        ("billing_payment", billing), ("technical_support", technical), ("store_info", facility),
        ("complaint", handoff)) if active}
    if multiple:
        return q, {"other"}
    # Resolve only explicit current goals. '결제' and '주차장' are often background.
    if settlement and not receipt:
        supported = {"billing_payment"}
    elif refund and _has(r"환[불볼].{0,12}(?:요청|부탁|받|해|가능|절차)|취소\s*(?:요청|부탁|해주세요)", q):
        supported = {"refund_exchange"}
    elif failure and not approve_action:
        supported = {"technical_support"}
    elif approval and approve_action and not _has(r"버튼|활성화|업로드.{0,8}(?:안|않)|화면.{0,8}오류", q):
        supported = {"shipping_order"}
    elif receipt and not refund and not application and not facility:
        supported = {"billing_payment"}
    elif automatic and _has(r"해제|중지|끄|꺼|설정|등록|변경", q) and not refund and not failure:
        supported = {"billing_payment"}
    elif handoff and len(supported) > 1:
        # Contact method/angry tone alone must not force complaint.
        supported.discard("complaint")
    return q, supported


def requires_review(query, predicted=None):
    _, supported = _evidence(query)
    # 'other' is always held. No evidence or competing goals also require review.
    return predicted == "other" or len(supported) != 1 or predicted not in supported


def classify_explicit_intent(query):
    q, supported = _evidence(query)
    if len(q) > 100 or len(supported) != 1 or "other" in supported:
        return None
    if _has(r"말고|아니|원하지|별도로|각각|따로|규칙|분류|instructions|ignore", q):
        return None
    category = next(iter(supported))
    # Full requests only; all longer/contextual inquiries still call Laya.
    patterns = {
        "shipping_order": r"(?:정기권\s*)?(?:신청\s*)?승인\s*(?:해\s*주세요|해주세요|부탁드립니다|부탁드려요)[.!?]*",
        "billing_payment": r"(?:다음\s*달\s*)?자동\s*결제[를을]?\s*(?:해제|중지)\s*해\s*주세요[.!?]*|영수증[을를]?\s*(?:발급|보내)\s*주세요[.!?]*",
        "refund_exchange": r"(?:구매한\s*)?(?:정기권|이용권)[을를]?\s*(?:취소|환불)\s*해\s*주세요[.!?]*",
        "technical_support": r"(?:앱|어플|차단기|결제|로그인)[이가은는]?\s*(?:안\s*(?:됩니다|돼요|열려요)|되지\s*않습니다)[.!?]*",
    }
    if category in patterns and re.fullmatch(patterns[category], q):
        return category, "parking_complete_request"
    return None
