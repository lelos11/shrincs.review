# Own stdlib-only recomputation for the finding (reads no external file). Run: python3 recompute_expected_work.py
from decimal import Decimal as D, getcontext
from math import comb
import math
getcontext().prec=60
a,k,h=13,10,45
N=2**h
qs=2**40
pr=D(1)/D(N)
# R~Binomial(qs, 2^-45); truncate r<=12
def pmf(r):
    # exact-ish: comb(qs,r) p^r (1-p)^(qs-r)
    c=D(comb(qs,r))
    return c*pr**r*( (1-pr).ln()*(qs-r)).exp()
q=D(1)-D(2)**-a   # 1-2^-13
q2=D(1)-D(2)**-(a-1)
def gam(U):
    tot=D(0)
    for r in range(0,14):
        pm=pmf(r)
        prev=1-q**r
        psib=q**r-q2**r
        s=sum(D(comb(k,u))*(psib**u if u else D(1))*(prev**(k-u) if k-u else D(1)) for u in range(0,U+1))
        tot+=pm*s
    return tot
lg=lambda x: float(x.ln()/D(2).ln())
g0=gam(0); g1=gam(1)
print("log2 G0",lg(g0),"log2 G<=1",lg(g1))
# E[u|hit] for U=1: P(u=1)/G<=1
def g_u1():
    tot=D(0)
    for r in range(0,14):
        pm=pmf(r); prev=1-q**r; psib=q**r-q2**r
        tot+=pm*k*psib*prev**(k-1)
    return tot
Eu=g_u1()/g1
print("E[u|hit]",Eu)
# optimal repeated-fixed-run constant: min_y y/(2 sin^2 y)
best=min((y/(2*math.sin(y)**2),y) for y in [i/100000 for i in range(50000,150000)])
print("min const",best)
c=best[0]
srch=c/math.sqrt(float(g1))
print("search log2",math.log2(srch))
print("Grover-only revealed expected log2", math.log2(c/math.sqrt(float(g0))))
# inversion cost: K=1+Poisson(1); run of r=alpha*2^63 iterations: success sin^2((2r+1)th), th=asin(sqrt(K/2^128))
# in units of 2^64: expected cost given K = (alpha/2)/sin^2(alpha sqrt K)
def inv(alpha, nmax=40):
    e=0.0
    for j in range(nmax):
        K=1+j
        w=math.exp(-1)/math.factorial(j)
        e+=w*(alpha/2)/math.sin(alpha*math.sqrt(K))**2
    return e
bestinv=min((inv(i/1000),i/1000) for i in range(100,1200))
print("inv best (units 2^64)",bestinv, "at 0.85:",inv(0.85))
for al in (0.85,bestinv[1]):
    tot=srch/2**64+float(Eu)*inv(al)
    print("alpha",al,"total log2 expected work",64+math.log2(tot))
# single-preimage K=1 only variant
def inv1(alpha): return (alpha/2)/math.sin(alpha)**2
b1=min((inv1(i/1000),i/1000) for i in range(100,1500))
print("K=1 inv best",b1, "total",64+math.log2(srch/2**64+float(Eu)*b1[0]))
# pi/4 near-certain
print("pi/4 both K=1:",64+math.log2((math.pi/4)/math.sqrt(float(g1))/2**64+float(Eu)*math.pi/4))
