const symbol=new URLSearchParams(location.search).get('symbol');
if (/^(sh|sz|bj)\d{6}$/.test(symbol??'')) {
  const url=new URL('https://quotes.sina.cn/cn/api/jsonp_v2.php/dividendQuote/CN_MarketDataService.getKLineData');
  url.search=new URLSearchParams({symbol,scale:240,ma:'no',datalen:70});
  window.dividendQuote=(rows)=>parent.postMessage({symbol,rows},'*');
  const script=document.createElement('script');
  script.src=url.href;
  script.onerror=()=>parent.postMessage({symbol,rows:null},'*');
  document.head.append(script);
}
